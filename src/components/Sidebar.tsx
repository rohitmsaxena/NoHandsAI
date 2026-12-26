import {useEffect, useLayoutEffect, useRef, useState} from "react";
import classNames from "classnames";
import {createApi, useUiState} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import {Message, Request} from "./Message.tsx";
import {Models} from "./Models.tsx";
import {SaveExample} from "./SaveExample.tsx";
import {Settings} from "./Settings.tsx";
import {Teach} from "./Teach.tsx";
import {Workflows} from "./Workflows.tsx";
import "./Sidebar.css";
import type {ChatAttachment, ProviderId, SidebarApi, SidebarUiState} from "../../shared/types.ts";

const api = createApi<SidebarApi>();
const openLink = (url: string) => void api.openLink(url);

const views = {agent: "Agent", workflows: "Workflows", models: "Models", teach: "Teach"} as const;
type View = keyof typeof views | "settings";

export function Sidebar() {
    const state = useUiState<SidebarUiState>(api.getState);
    const [view, setView] = useState<View>("agent");
    /** Where to return after adding a key from a workflow step, and which provider to show */
    const [keyFor, setKeyFor] = useState<{provider: ProviderId, from: View} | null>(null);
    if (state == null)
        return null;

    const {activeProvider, providers} = state.settings;
    const provider = activeProvider == null ? null : providers[activeProvider];
    // The agent can't do anything before there's a model
    const shown = view === "agent" && provider == null ? "settings" : view;

    return <div className="sidebar">
        <header>
            <nav>
                {Object.entries(views).map(([id, name]) => <button
                    key={id}
                    aria-current={shown === id ? "page" : undefined}
                    onClick={() => setView(id as View)}
                >
                    {name}
                </button>)}
            </nav>
            <button
                className={classNames("iconButton", shown === "settings" && "on")}
                title="Settings"
                aria-label="Settings"
                onClick={() => setView(view === "settings" ? "agent" : "settings")}
            >
                <Icon name="settings" />
            </button>
        </header>

        {shown === "settings" && <Settings
            key={keyFor?.provider}
            settings={state.settings}
            api={api}
            open={keyFor?.provider}
            onConnected={() => {
                setView(keyFor?.from ?? "agent");
                setKeyFor(null);
            }}
        />}
        {shown === "models" && <Models library={state.library} api={api} />}
        {shown === "teach" && <Teach teach={state.teach} api={api} />}
        {shown === "workflows" && <Workflows
            state={state}
            api={api}
            onOpenSettings={(provider) => {
                setKeyFor(provider == null ? null : {provider, from: "workflows"});
                setView("settings");
            }}
        />}
        {shown === "agent" && <>
            <div className="chatBar">
                <select
                    className="modelPicker"
                    aria-label="Model"
                    value={provider!.model}
                    onChange={(event) => void api.selectModel(activeProvider!, event.target.value)}
                >
                    {provider!.models.map((model) => <option key={model}>{model}</option>)}
                </select>
                {state.items.length > 0 && <button
                    className="iconButton"
                    title="New chat"
                    aria-label="New chat"
                    onClick={() => void api.reset()}
                >
                    <Icon name="plus" />
                </button>}
            </div>
            {state.attachment != null && <Attachment attachment={state.attachment} />}
            <Chat state={state} />
        </>}
    </div>;
}

/** Says which tabs this chat belongs to. The agent can't see or use any others */
function Attachment({attachment}: {attachment: ChatAttachment}) {
    const isGroup = attachment.kind === "group";
    const name = attachment.name.trim() || (isGroup ? "Unnamed group" : "New tab");

    return <p
        className="attachment"
        title={isGroup ? "The agent works only in this group's tabs. Tabs it opens join the group." : "The agent works only in this tab. Tabs it opens are grouped with it."}
    >
        <span className="attachmentDot" style={attachment.color == null ? undefined : {background: `var(--group-${attachment.color})`}} />
        <span className="attachmentName">{isGroup ? "Group" : "Tab"}: {name}</span>
        {isGroup && <small>{attachment.tabCount} {attachment.tabCount === 1 ? "tab" : "tabs"}</small>}
    </p>;
}

function Chat({state}: {state: SidebarUiState}) {
    const listRef = useRef<HTMLDivElement>(null);
    const isAtBottom = useRef(true);

    // Follows new messages, unless the user scrolled up to read
    useLayoutEffect(() => {
        if (isAtBottom.current && listRef.current != null)
            listRef.current.scrollTop = listRef.current.scrollHeight;
    }, [state.items, state.pending, state.status]);

    return <>
        <div
            className="messages"
            ref={listRef}
            onScroll={({currentTarget: list}) => {
                isAtBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
            }}
        >
            {state.items.length === 0 && <div className="empty">
                <p>Tell the agent what to do in this {state.attachment?.kind === "group" ? "group of tabs" : "tab"}.</p>
                <p>It works from screenshots of the tab, which go to the model you picked. Close anything private first.</p>
            </div>}
            {state.items.map((item) => <Message key={item.id} item={item} onLink={openLink} />)}
            {state.status === "idle" && state.items.at(-1)?.type === "assistant" && <SaveExample
                key={state.items.at(-1)!.id}
                answer={state.items.at(-1)!.text}
                onSave={(answer) => api.saveChatExample(answer)}
            />}
            {state.status === "running" && <div className="working"><span className="spinner" />Working</div>}
        </div>
        {state.pending != null && <Request
            key={state.pending.id}
            request={state.pending}
            onRespond={(answer) => void api.respond(state.pending!.id, answer)}
        />}
        {state.busyElsewhere != null && <p className="elsewhere">
            The agent is working in {state.busyElsewhere}.
            <button className="linkButton" onClick={() => void api.showBusyChat()}>Show it</button>
        </p>}
        <Composer
            status={state.status}
            blockedBy={state.workflows.run?.status === "running" ? "A workflow is running" : state.busyElsewhere != null ? "Wait for the other chat to finish" : null}
        />
    </>;
}

function Composer({status, blockedBy}: {status: SidebarUiState["status"], blockedBy: string | null}) {
    const isBlocked = blockedBy != null;
    const [text, setText] = useState("");
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const isBusy = status !== "idle";

    useLayoutEffect(() => {
        const input = inputRef.current!;
        input.style.height = "auto";
        input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
    }, [text]);

    useEffect(() => inputRef.current?.focus(), []);

    const submit = () => {
        if (isBusy || isBlocked || text.trim() === "")
            return;

        void api.send(text);
        setText("");
    };

    return <div className="composer">
        <textarea
            ref={inputRef}
            rows={1}
            value={text}
            placeholder={blockedBy ?? "What should I do?"}
            aria-label="Message"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
                }
            }}
        />
        {isBusy
            ? <button className="round" title="Stop" aria-label="Stop" onClick={() => void api.stop()}><Icon name="stop" filled /></button>
            : <button className="round" title="Send" aria-label="Send" disabled={isBlocked || text.trim() === ""} onClick={submit}><Icon name="send" /></button>}
    </div>;
}
