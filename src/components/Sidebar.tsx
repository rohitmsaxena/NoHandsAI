import {useEffect, useLayoutEffect, useRef, useState} from "react";
import classNames from "classnames";
import {createApi, useUiState} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import {Markdown} from "./Markdown.tsx";
import {Settings} from "./Settings.tsx";
import "./Sidebar.css";
import type {AgentUiState, ChatItem, PendingRequest, SidebarApi} from "../../shared/types.ts";

const api = createApi<SidebarApi>();

export function Sidebar() {
    const state = useUiState<AgentUiState>(api.getState);
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    if (state == null)
        return null;

    const {activeProvider, providers} = state.settings;
    const provider = activeProvider == null ? null : providers[activeProvider];
    const showSettings = isSettingsOpen || provider == null;

    return <div className="sidebar">
        <header>
            <h1>{showSettings ? "Settings" : "Agent"}</h1>
            {!showSettings && <select
                className="modelPicker"
                aria-label="Model"
                value={provider.model}
                onChange={(event) => void api.selectModel(activeProvider!, event.target.value)}
            >
                {provider.models.map((model) => <option key={model}>{model}</option>)}
            </select>}
            {!showSettings && state.items.length > 0 && <button
                className="iconButton"
                title="New chat"
                aria-label="New chat"
                onClick={() => void api.reset()}
            >
                <Icon name="plus" />
            </button>}
            {provider != null && <button
                className={classNames("iconButton", showSettings && "on")}
                title={showSettings ? "Back to chat" : "Settings"}
                aria-label={showSettings ? "Back to chat" : "Settings"}
                onClick={() => setIsSettingsOpen(!isSettingsOpen)}
            >
                <Icon name={showSettings ? "close" : "settings"} />
            </button>}
        </header>

        {showSettings
            ? <Settings settings={state.settings} api={api} onConnected={() => setIsSettingsOpen(false)} />
            : <Chat state={state} />}
    </div>;
}

function Chat({state}: {state: AgentUiState}) {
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
            {state.items.map((item) => <Message key={item.id} item={item} />)}
            {state.status === "running" && <div className="working"><span className="spinner" />Working</div>}
        </div>
        {state.pending != null && <Request key={state.pending.id} request={state.pending} />}
        <Composer status={state.status} />
    </>;
}

function Message({item}: {item: ChatItem}) {
    if (item.type === "assistant")
        return <Markdown text={item.text} onLink={(url) => void api.openLink(url)} />;

    if (item.type === "action")
        return <div className={classNames("action", item.status)}>
            {item.status === "running" ? <span className="spinner" /> : <Icon name={item.status === "done" ? "check" : "close"} />}
            <span>{item.text}</span>
        </div>;

    return <div className={item.type}>{item.text}</div>;
}

function Request({request}: {request: PendingRequest}) {
    const [answer, setAnswer] = useState("");
    const respond = (text: string) => void api.respond(request.id, text);

    if (request.kind === "approval")
        return <section className="request" aria-label="Approval needed">
            <strong>Allow this?</strong>
            <p>{request.text}</p>
            <div className="requestButtons">
                <button className="primary" onClick={() => respond("allow")}>Allow</button>
                <button className="secondary" onClick={() => respond("deny")}>Don't allow</button>
            </div>
            {request.canAllowRest && <button className="textButton" onClick={() => respond("allow-all")}>Allow the rest of this task</button>}
        </section>;

    return <section className="request" aria-label="Question from the agent">
        <strong>The agent needs you</strong>
        <p>{request.text}</p>
        <form
            onSubmit={(event) => {
                event.preventDefault();
                respond(answer.trim() || "Done");
            }}
        >
            <input autoFocus value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Answer, or leave empty for “Done”" />
            <button className="primary">{answer.trim() === "" ? "Done" : "Reply"}</button>
        </form>
    </section>;
}

function Composer({status}: {status: AgentUiState["status"]}) {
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
        if (isBusy || text.trim() === "")
            return;

        void api.send(text);
        setText("");
    };

    return <div className="composer">
        <textarea
            ref={inputRef}
            rows={1}
            value={text}
            placeholder="What should I do?"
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
            : <button className="round" title="Send" aria-label="Send" disabled={text.trim() === ""} onClick={submit}><Icon name="send" /></button>}
    </div>;
}
