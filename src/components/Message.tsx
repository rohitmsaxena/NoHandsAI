import {useState} from "react";
import classNames from "classnames";
import {Icon} from "./Icon.tsx";
import {Markdown} from "./Markdown.tsx";
import type {ChatItem, PendingRequest} from "../../shared/types.ts";

export function Message({item, onLink}: {item: ChatItem, onLink(url: string): void}) {
    if (item.type === "assistant")
        return <Markdown text={item.text} onLink={onLink} />;

    if (item.type === "action")
        return <div className={classNames("action", item.status)}>
            {item.status === "running" ? <span className="spinner" /> : <Icon name={item.status === "done" ? "check" : "close"} />}
            <span>{item.text}</span>
        </div>;

    return <div className={item.type}>{item.text}</div>;
}

export function Request({request, onRespond}: {request: PendingRequest, onRespond(answer: string): void}) {
    const [answer, setAnswer] = useState("");

    if (request.kind === "approval")
        return <section className="request" aria-label="Approval needed">
            <strong>Allow this?</strong>
            <p>{request.text}</p>
            <div className="requestButtons">
                <button className="primary" onClick={() => onRespond("allow")}>Allow</button>
                <button className="secondary" onClick={() => onRespond("deny")}>Don't allow</button>
            </div>
            {request.canAllowRest && <button className="textButton" onClick={() => onRespond("allow-all")}>Allow the rest of this task</button>}
        </section>;

    return <section className="request" aria-label="Question from the agent">
        <strong>The agent needs you</strong>
        <p>{request.text}</p>
        <form
            onSubmit={(event) => {
                event.preventDefault();
                onRespond(answer.trim() || "Done");
            }}
        >
            <input autoFocus value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Answer, or leave empty for “Done”" />
            <button className="primary">{answer.trim() === "" ? "Done" : "Reply"}</button>
        </form>
    </section>;
}
