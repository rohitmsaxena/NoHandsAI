import {useEffect, useLayoutEffect, useRef, useState} from "react";
import classNames from "classnames";
import {createApi, useUiState} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import {Message, Request} from "./Message.tsx";
import {Models} from "./Models.tsx";
import {Settings} from "./Settings.tsx";
import {Workflows} from "./Workflows.tsx";
import "./Sidebar.css";
import type {SidebarApi, SidebarUiState} from "../../shared/types.ts";

const api = createApi<SidebarApi>();
const openLink = (url: string) => void api.openLink(url);

const views = {agent: "Agent", workflows: "Workflows", models: "Models"} as const;
type View = keyof typeof views | "settings";

export function Sidebar() {
    const state = useUiState<SidebarUiState>(api.getState);
    const [view, setView] = useState<View>("agent");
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

        {shown === "settings" && <Settings settings={state.settings} api={api} onConnected={() => setView("agent")} />}
        {shown === "models" && <Models library={state.library} api={api} />}
        {shown === "workflows" && <Workflows state={state} api={api} onOpenSettings={() => setView("settings")} />}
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
            <Chat state={state} />
        </>}
    </div>;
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
                <p>Tell the agent what to do in this browser.</p>
                <p>It works from screenshots of the tab, which go to the model you picked. Close anything private first.</p>
            </div>}
            {state.items.map((item) => <Message key={item.id} item={item} onLink={openLink} />)}
            {state.status === "running" && <div className="working"><span className="spinner" />Working</div>}
        </div>
        {state.pending != null && <Request
            key={state.pending.id}
            request={state.pending}
            onRespond={(answer) => void api.respond(state.pending!.id, answer)}
        />}
        <Composer status={state.status} isBlocked={state.workflows.run?.status === "running"} />
    </>;
}

function Composer({status, isBlocked}: {status: SidebarUiState["status"], isBlocked: boolean}) {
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
            placeholder={isBlocked ? "A workflow is running" : "What should I do?"}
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
