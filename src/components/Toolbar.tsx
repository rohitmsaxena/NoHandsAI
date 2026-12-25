import {type CSSProperties, type DragEvent, useEffect, useRef, useState} from "react";
import classNames from "classnames";
import {createApi, formatSize, useUiState} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import "./Toolbar.css";
import type {Bookmark, BrowserUiState, FileDownload, FindState, PageDialog, TabGroupInfo, TabInfo, ToolbarApi} from "../../shared/types.ts";

const api = createApi<ToolbarApi>();
const dragType = "application/x-nohands-tab";
const groupStyle = (group: TabGroupInfo | undefined) => (
    group == null ? undefined : {"--group": `var(--group-${group.color})`} as CSSProperties
);

export function Toolbar() {
    const state = useUiState<BrowserUiState>(api.getState);
    if (state == null)
        return null;

    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const isBookmarked = state.bookmarks.some((bookmark) => bookmark.url === active?.url);

    return <div className="toolbar">
        <div className="tabs" role="tablist">
            {state.tabs.map((tab, index) => {
                const group = state.groups.find((item) => item.id === tab.groupId);
                const startsGroup = group != null && state.tabs[index - 1]?.groupId !== group.id;
                return [
                    startsGroup && <GroupLabel
                        key={group.id}
                        group={group}
                        count={state.tabs.filter((other) => other.groupId === group.id).length}
                        isEditing={state.editingGroupId === group.id}
                    />,
                    group?.collapsed !== true && <TabButton key={tab.id} tab={tab} group={group} isActive={tab.id === state.activeTabId} />
                ];
            })}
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
            {state.downloads.length > 0 && <button
                className={classNames("iconButton", state.downloadsOpen && "on")}
                aria-pressed={state.downloadsOpen}
                title={state.downloadsOpen ? "Hide downloads" : "Show downloads"}
                aria-label={state.downloadsOpen ? "Hide downloads" : "Show downloads"}
                onClick={() => void api.toggleDownloads()}
            >
                <Icon name="download" />
            </button>}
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
        {state.downloadsOpen && <div className="downloads" aria-label="Downloads">
            {state.downloads.toReversed().map((file) => <DownloadChip key={file.id} file={file} />)}
            <button className="textButton" onClick={() => void api.clearDownloads()}>Clear</button>
        </div>}
        {state.find != null && <FindBar key={active?.id} find={state.find} />}
        {active?.dialog != null && <DialogBar key={active.id} tabId={active.id} dialog={active.dialog} />}
    </div>;
}

/** The name in front of a group's tabs. Clicking it hides or shows them */
function GroupLabel({group, count, isEditing}: {group: TabGroupInfo, count: number, isEditing: boolean}) {
    const name = group.name || (group.collapsed ? `${count} ${count === 1 ? "tab" : "tabs"}` : "");

    if (isEditing)
        return <input
            className="groupName"
            style={groupStyle(group)}
            defaultValue={group.name}
            placeholder="Name this group"
            aria-label="Group name"
            maxLength={60}
            autoFocus
            onFocus={(event) => event.target.select()}
            onBlur={(event) => void api.renameGroup(group.id, event.target.value)}
            onKeyDown={(event) => {
                if (event.key === "Enter")
                    event.currentTarget.blur();
                else if (event.key === "Escape") {
                    event.currentTarget.value = group.name;
                    event.currentTarget.blur();
                }
            }}
        />;

    return <button
        className={classNames("groupLabel", name === "" && "unnamed")}
        style={groupStyle(group)}
        aria-expanded={!group.collapsed}
        aria-label={`Group ${group.name || "without a name"}, ${count} ${count === 1 ? "tab" : "tabs"}`}
        title={group.collapsed ? "Show this group's tabs" : "Hide this group's tabs"}
        onClick={() => void api.toggleGroup(group.id)}
        onContextMenu={(event) => {
            event.preventDefault();
            void api.showGroupMenu(group.id);
        }}
        onDragOver={(event) => event.dataTransfer.types.includes(dragType) && event.preventDefault()}
        onDrop={(event) => void api.groupTab(event.dataTransfer.getData(dragType), group.id)}
    >
        {name}
    </button>;
}

function DownloadChip({file}: {file: FileDownload}) {
    const status = {
        running: file.total > 0 ? `${Math.round(100 * file.received / file.total)}%` : formatSize(file.received),
        done: formatSize(file.received),
        failed: "Failed",
        cancelled: "Cancelled"
    }[file.status];

    return <div className={classNames("fileChip", file.status)}>
        <button
            title={file.status === "done" ? `Show ${file.name} in its folder` : file.name}
            disabled={file.status !== "done"}
            onClick={() => void api.showDownload(file.id)}
        >
            <span className="downloadName">{file.name}</span>
            <small>{status}</small>
        </button>
        {file.status === "running" && <button
            className="bookmarkRemove"
            title="Cancel download"
            aria-label={`Cancel ${file.name}`}
            onClick={() => void api.cancelDownload(file.id)}
        >
            <Icon name="close" />
        </button>}
    </div>;
}

function FindBar({find}: {find: FindState}) {
    const inputRef = useRef<HTMLInputElement>(null);
    const [text, setText] = useState("");

    useEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, [find.focusRequest]);

    return <div className="findBar" role="search">
        <input
            ref={inputRef}
            value={text}
            placeholder="Find in page"
            aria-label="Find in page"
            spellCheck={false}
            onChange={(event) => {
                setText(event.target.value);
                void api.find(event.target.value, true);
            }}
            onKeyDown={(event) => {
                if (event.key === "Enter")
                    void api.find(text, !event.shiftKey);
                else if (event.key === "Escape")
                    void api.closeFind();
            }}
        />
        <small aria-live="polite">{text === "" ? "" : find.matches === 0 ? "Not found" : `${find.current} of ${find.matches}`}</small>
        <button className="iconButton" title="Previous" aria-label="Previous match" disabled={find.matches === 0} onClick={() => void api.find(text, false)}>
            <Icon name="up" />
        </button>
        <button className="iconButton" title="Next" aria-label="Next match" disabled={find.matches === 0} onClick={() => void api.find(text, true)}>
            <Icon name="down" />
        </button>
        <button className="iconButton" title="Close" aria-label="Close find" onClick={() => void api.closeFind()}>
            <Icon name="close" />
        </button>
    </div>;
}

/** A page's alert or confirm. It belongs to its tab, so one page can't keep the whole window waiting */
function DialogBar({tabId, dialog}: {tabId: string, dialog: PageDialog}) {
    const answer = (accept: boolean) => void api.answerDialog(tabId, accept);

    return <div
        className="dialogBar"
        role="alertdialog"
        aria-label={`Message from ${dialog.origin}`}
        onKeyDown={(event) => event.key === "Escape" && answer(dialog.kind === "alert")}
    >
        <span className="dialogText" title={dialog.message}><strong>{dialog.origin} says:</strong> {dialog.message}</span>
        <button className="dialogButton primary" autoFocus onClick={() => answer(true)}>OK</button>
        {dialog.kind === "confirm" && <button className="dialogButton" onClick={() => answer(false)}>Cancel</button>}
    </div>;
}

function TabButton({tab, group, isActive}: {tab: TabInfo, group: TabGroupInfo | undefined, isActive: boolean}) {
    const ref = useRef<HTMLDivElement>(null);
    const [failedIcon, setFailedIcon] = useState<string | null>(null);

    useEffect(() => {
        if (isActive)
            ref.current?.scrollIntoView({inline: "nearest", block: "nearest"});
    }, [isActive]);

    return <div
        ref={ref}
        className={classNames("tab", isActive && "active", tab.agentActive && "agent", group != null && "grouped")}
        style={groupStyle(group)}
        draggable
        onDragStart={(event) => {
            event.dataTransfer.setData(dragType, tab.id);
            event.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(event) => event.dataTransfer.types.includes(dragType) && event.preventDefault()}
        onDrop={(event: DragEvent<HTMLDivElement>) => {
            const dragged = event.dataTransfer.getData(dragType);
            const {left, width} = event.currentTarget.getBoundingClientRect();
            if (dragged !== "" && dragged !== tab.id)
                void api.moveTab(dragged, tab.id, event.clientX < left + width / 2 ? "before" : "after");
        }}
        onContextMenu={(event) => {
            event.preventDefault();
            void api.showTabMenu(tab.id);
        }}
        onAuxClick={(event) => event.button === 1 && void api.closeTab(tab.id)}
    >
        <button
            className="tabMain"
            role="tab"
            aria-selected={isActive}
            title={tab.agentActive ? `${tab.title} (agent working)` : tab.title}
            onClick={() => void api.switchTab(tab.id)}
        >
            {tab.dialog != null
                ? <span className="tabAlert" title="This page is showing a message" />
                : tab.isLoading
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
        data-tab={tabId}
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
