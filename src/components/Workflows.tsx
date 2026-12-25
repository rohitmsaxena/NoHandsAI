import {useEffect, useRef, useState} from "react";
import classNames from "classnames";
import {newStep, templates} from "../lib/templates.ts";
import {
    type Effort, findProblem, leavesComputer, maxAnswerTokens, maxSteps, pageInput, requestInput, supportedOptions, type Workflow,
    type WorkflowStep
} from "../../shared/workflow.ts";
import {type ProviderId, providerIds, type SettingsInfo, type SidebarApi, type SidebarUiState, type StepRun, type WorkflowRun} from "../../shared/types.ts";
import {Icon} from "./Icon.tsx";
import {Markdown} from "./Markdown.tsx";
import {Message, Request} from "./Message.tsx";
import "./Models.css";
import "./Workflows.css";
import type {Remote} from "../lib/ui.ts";

type Api = Remote<SidebarApi>;

const providerNames: Record<ProviderId, string> = {
    anthropic: "Anthropic", openai: "OpenAI", downloaded: "Downloaded", local: "On this computer", remote: "Your own server"
};

const effortNames: Record<Effort, string> = {low: "Low", medium: "Medium", high: "High", xhigh: "Very high", max: "Maximum"};
/** The hosted providers that a step can add by entering a key */
const keyProviders = ["anthropic", "openai"] as const;

export function Workflows({state, api, onOpenSettings}: {state: SidebarUiState, api: Api, onOpenSettings(provider?: ProviderId): void}) {
    const [draft, setDraft] = useState<Workflow | null>(null);
    const {run, list} = state.workflows;

    if (run != null)
        return <RunView run={run} settings={state.settings} api={api} />;
    if (draft != null)
        return <Editor workflow={draft} settings={state.settings} api={api} onClose={() => setDraft(null)} onAddKey={onOpenSettings} />;

    return <div className="workflows">
        {list.map((workflow) => <button key={workflow.id} className="workflowRow" onClick={() => setDraft(workflow)}>
            <strong>{workflow.name.trim() || "Untitled workflow"}</strong>
            <small>{workflow.steps.map((step, index) => step.name || `Step ${index + 1}`).join(", ")}</small>
        </button>)}

        <h2>{list.length === 0 ? "Chain models together. Start with one of these:" : "New workflow"}</h2>
        {templates.map((template) => <button
            key={template.name}
            className="workflowRow"
            onClick={() => {
                const workflow = template.create(state.settings);
                void api.saveWorkflow(JSON.stringify(workflow));
                setDraft(workflow);
            }}
        >
            <strong>{template.name}</strong>
            <small>{template.description}</small>
        </button>)}
        {state.settings.activeProvider == null && <p className="quiet">
            Steps need a model. <button className="linkButton" onClick={() => onOpenSettings()}>Connect one in Settings</button>, or download one under Models.
        </p>}
    </div>;
}

function Editor({workflow: initial, settings, api, onClose, onAddKey}: {
    workflow: Workflow, settings: SettingsInfo, api: Api, onClose(): void, onAddKey(provider: ProviderId): void
}) {
    const [workflow, setWorkflow] = useState(initial);
    const [openStep, setOpenStep] = useState<string | null>(initial.steps[0]!.id);
    const [text, setText] = useState("");
    const [fileName, setFileName] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const latest = useRef(workflow);

    const change = (next: Workflow) => {
        latest.current = next;
        setWorkflow(next);
        setError(null);
    };

    const isDeleted = useRef(false);
    const save = async () => {
        if (!isDeleted.current)
            await api.saveWorkflow(JSON.stringify(latest.current));
    };

    // Saves shortly after the last change, and right away when the editor closes
    useEffect(() => {
        const timer = setTimeout(() => void save(), 400);
        return () => clearTimeout(timer);
    }, [workflow]);
    useEffect(() => () => void save(), []);

    const changeStep = (id: string, values: Partial<WorkflowStep>) => (
        change({...workflow, steps: workflow.steps.map((step) => (step.id === id ? {...step, ...values} : step))})
    );
    /** Steps can only use earlier ones, so moving or removing a step can end a connection */
    const changeOrder = (steps: WorkflowStep[]) => change({
        ...workflow,
        steps: steps.map((step, index) => ({
            ...step,
            inputs: step.inputs.filter((input) => (
                input === requestInput || input === pageInput || steps.slice(0, index).some((earlier) => earlier.id === input)
            ))
        }))
    });
    const move = (index: number, by: -1 | 1) => {
        const steps = [...workflow.steps];
        [steps[index], steps[index + by]] = [steps[index + by]!, steps[index]!];
        changeOrder(steps);
    };

    const usesText = workflow.steps.some((step) => step.inputs.includes(requestInput));
    const problem = findProblem(workflow, settings);

    const start = async () => {
        await save();
        const result = await api.runWorkflow(workflow.id, text);
        if (!result.ok)
            setError(result.error);
    };

    const attach = async () => {
        const result = await api.pickFile();
        if (!result.ok)
            setError(result.error);
        else if (result.value != null) {
            setText(result.value.text);
            setFileName(result.value.name);
            setError(null);
        }
    };

    return <>
        <div className="workflows">
            <div className="editorTop">
                <button
                    className="iconButton"
                    title="All workflows"
                    aria-label="All workflows"
                    onClick={() => void save().then(onClose)}
                >
                    <Icon name="back" />
                </button>
                <input
                    className="titleInput"
                    value={workflow.name}
                    aria-label="Workflow name"
                    maxLength={200}
                    onChange={(event) => change({...workflow, name: event.target.value})}
                />
                <button
                    className="iconButton"
                    title="Delete workflow"
                    aria-label="Delete workflow"
                    onClick={() => {
                        if (!window.confirm(`Delete “${workflow.name}”?`))
                            return;

                        isDeleted.current = true;
                        void api.removeWorkflow(workflow.id).then(onClose);
                    }}
                >
                    <Icon name="trash" />
                </button>
            </div>

            <ol className="steps">
                {workflow.steps.map((step, index) => <li key={step.id}>
                    <StepCard
                        step={step}
                        index={index}
                        workflow={workflow}
                        settings={settings}
                        isOpen={openStep === step.id}
                        onToggle={() => setOpenStep(openStep === step.id ? null : step.id)}
                        onChange={(values) => changeStep(step.id, values)}
                        onMove={(by) => move(index, by)}
                        onRemove={() => changeOrder(workflow.steps.filter((other) => other !== step))}
                        onAddKey={(provider) => void save().then(() => onAddKey(provider))}
                    />
                </li>)}
            </ol>
            <button
                className="secondary addStep"
                disabled={workflow.steps.length >= maxSteps}
                onClick={() => {
                    const step = newStep(settings, [workflow.steps.at(-1)!.id]);
                    change({...workflow, steps: [...workflow.steps, step]});
                    setOpenStep(step.id);
                }}
            >
                <Icon name="plus" /> Add step
            </button>
        </div>

        <div className="runBar">
            {usesText && <>
                <textarea
                    value={text}
                    rows={3}
                    aria-label="Your text"
                    placeholder="Your text for the first step"
                    maxLength={180_000}
                    onChange={(event) => {
                        setText(event.target.value);
                        setFileName(null);
                    }}
                />
                {fileName != null && <small className="quiet">From {fileName}</small>}
            </>}
            {(error ?? problem) != null && <p className="formError" role="alert">{error ?? problem}</p>}
            <div className="formButtons">
                <button className="primary" disabled={problem != null || (usesText && text.trim() === "")} onClick={() => void start()}>Run</button>
                {usesText && <button className="secondary" onClick={() => void attach()}>Use a text file</button>}
            </div>
        </div>
    </>;
}

function inputName(input: string, workflow: Workflow) {
    if (input === requestInput)
        return "Your text";
    if (input === pageInput)
        return "A picture of the open page";

    const index = workflow.steps.findIndex((step) => step.id === input);
    return `Result of ${workflow.steps[index]?.name || `step ${index + 1}`}`;
}

/** Says in plain words where a step's data goes */
function Destination({step, workflow, settings}: {step: WorkflowStep, workflow: Workflow, settings: SettingsInfo}) {
    if (step.provider == null || step.model === "")
        return null;

    const {baseUrl} = settings.providers[step.provider];
    if (!leavesComputer(step.provider, baseUrl, step.model))
        return <p className="destination">Stays on this computer</p>;

    const seen = [
        ...step.inputs.map((input) => inputName(input, workflow)),
        ...(step.kind === "browse" ? ["pictures of the pages it uses", "names of your open tabs"] : [])
    ].map((name, index) => (index === 0 ? name : name[0]!.toLowerCase() + name.slice(1)));
    const target = step.provider === "local" ? "a server outside this computer" : providerNames[step.provider].replace("Your own", "your own");
    return <p className="destination leaves">Sent to {target}: {seen.join(", ") || "nothing yet"}</p>;
}

/** How the step's model should work. Only the settings that model takes are shown */
function ModelSettings({step, settings, onChange}: {
    step: WorkflowStep, settings: SettingsInfo, onChange(values: Partial<WorkflowStep>): void
}) {
    if (step.provider == null || step.model === "")
        return null;

    const {efforts, temperature} = supportedOptions(step.provider, step.model, settings);
    const set = (values: WorkflowStep["options"]) => {
        const options = {...step.options, ...values};
        // A setting that's cleared goes back to the model's own default
        onChange({options: Object.fromEntries(Object.entries(options).filter(([, value]) => value != null && !Number.isNaN(value)))});
    };
    const number = (text: string) => (text.trim() === "" ? undefined : Number(text));

    return <fieldset className="modelSettings">
        <legend>Model settings</legend>
        {efforts.length > 0 && <label>
            How hard it thinks
            <select
                value={step.options.effort ?? ""}
                onChange={(event) => set({effort: (event.target.value || undefined) as Effort | undefined})}
            >
                <option value="">The model's default</option>
                {efforts.map((effort) => <option key={effort} value={effort}>{effortNames[effort]}</option>)}
            </select>
        </label>}
        <label>
            Longest answer, in tokens
            <input
                type="number"
                min={16}
                max={maxAnswerTokens}
                step={1}
                value={step.options.maxTokens ?? ""}
                placeholder="The model's default"
                onChange={(event) => set({maxTokens: number(event.target.value)})}
            />
        </label>
        {temperature && <label>
            Temperature, from 0 (steady) to 2 (varied)
            <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={step.options.temperature ?? ""}
                placeholder="The model's default"
                onChange={(event) => set({temperature: number(event.target.value)})}
            />
        </label>}
    </fieldset>;
}

function StepCard({step, index, workflow, settings, isOpen, onToggle, onChange, onMove, onRemove, onAddKey}: {
    step: WorkflowStep, index: number, workflow: Workflow, settings: SettingsInfo, isOpen: boolean,
    onToggle(): void, onChange(values: Partial<WorkflowStep>): void, onMove(by: -1 | 1): void, onRemove(): void,
    onAddKey(provider: ProviderId): void
}) {
    const label = step.name || `Step ${index + 1}`;
    const choices = [requestInput, ...(step.kind === "read" ? [pageInput] : []), ...workflow.steps.slice(0, index).map((earlier) => earlier.id)];
    const isMissing = step.provider != null && !settings.providers[step.provider].models.includes(step.model);

    return <section className={classNames("stepCard", isOpen && "open")} aria-label={label}>
        <button className="stepHeader" aria-expanded={isOpen} onClick={onToggle}>
            <strong>{label}</strong>
            <small>{step.model === "" ? "No model yet" : step.model.split("/").at(-1)}</small>
        </button>
        <Destination step={step} workflow={workflow} settings={settings} />

        {isOpen && <div className="stepForm">
            <label>
                Name
                <input
                    value={step.name}
                    maxLength={200}
                    placeholder={`Step ${index + 1}`}
                    onChange={(event) => onChange({name: event.target.value})}
                />
            </label>
            <label>
                What it does
                <select
                    value={step.kind}
                    onChange={(event) => onChange(event.target.value === "browse"
                        ? {kind: "browse", inputs: step.inputs.filter((input) => input !== pageInput)}
                        : {kind: "read"})}
                >
                    <option value="read">Works on its inputs</option>
                    <option value="browse">Uses the browser</option>
                </select>
            </label>
            <label>
                Model
                <select
                    value={step.provider == null ? "" : `${step.provider} ${step.model}`}
                    onChange={(event) => {
                        const [provider, ...model] = event.target.value.split(" ");
                        onChange({provider: provider as ProviderId, model: model.join(" ")});
                    }}
                >
                    {step.provider == null && <option value="" disabled>Pick a model</option>}
                    {isMissing && <option value={`${step.provider} ${step.model}`}>{step.model} (not available)</option>}
                    {providerIds.filter((id) => settings.providers[id].connected).map((id) => <optgroup key={id} label={providerNames[id]}>
                        {settings.providers[id].models.map((model) => <option key={model} value={`${id} ${model}`}>{model}</option>)}
                    </optgroup>)}
                </select>
            </label>
            {keyProviders.some((id) => !settings.providers[id].connected) && <p className="quiet addKey">
                To use a hosted model here:
                {keyProviders.filter((id) => !settings.providers[id].connected).map((id) => <button
                    key={id}
                    className="linkButton"
                    onClick={() => onAddKey(id)}
                >
                    Add an {providerNames[id]} key
                </button>)}
            </p>}
            <ModelSettings step={step} settings={settings} onChange={onChange} />
            <label>
                Instructions
                <textarea
                    rows={5}
                    value={step.instructions}
                    maxLength={20_000}
                    onChange={(event) => onChange({instructions: event.target.value})}
                />
            </label>
            <fieldset>
                <legend>What it gets</legend>
                {choices.map((input) => <label key={input} className="check">
                    <input
                        type="checkbox"
                        checked={step.inputs.includes(input)}
                        onChange={(event) => onChange({
                            inputs: event.target.checked ? [...step.inputs, input] : step.inputs.filter((other) => other !== input)
                        })}
                    />
                    {inputName(input, workflow)}
                </label>)}
            </fieldset>
            <fieldset>
                <legend>Afterwards</legend>
                <label className="check">
                    <input type="checkbox" checked={step.review} onChange={(event) => onChange({review: event.target.checked})} />
                    Let me check the result before it goes on
                </label>
                <label className="check">
                    <input type="checkbox" checked={step.mask} onChange={(event) => onChange({mask: event.target.checked})} />
                    Also mask emails, phone, card and ID numbers
                </label>
            </fieldset>
            <div className="stepButtons">
                <button className="iconButton" title="Move up" aria-label="Move up" disabled={index === 0} onClick={() => onMove(-1)}><Icon name="up" /></button>
                <button
                    className="iconButton"
                    title="Move down"
                    aria-label="Move down"
                    disabled={index === workflow.steps.length - 1}
                    onClick={() => onMove(1)}
                >
                    <Icon name="down" />
                </button>
                <button className="iconButton" title="Remove step" aria-label="Remove step" disabled={workflow.steps.length === 1} onClick={onRemove}>
                    <Icon name="trash" />
                </button>
            </div>
        </div>}
    </section>;
}

const runTitles: Record<WorkflowRun["status"], string> = {running: "Running", done: "Finished", failed: "Didn't finish", stopped: "Stopped"};

function RunView({run, settings, api}: {run: WorkflowRun, settings: SettingsInfo, api: Api}) {
    const {workflow} = run;

    return <>
        <div className="workflows">
            <div className="editorTop">
                <h2 className="runTitle">{workflow.name}<small>{runTitles[run.status]}</small></h2>
            </div>
            <ol className="steps">
                {workflow.steps.map((step, index) => <li key={step.id}>
                    <StepResult
                        step={step}
                        index={index}
                        result={run.steps[index]!}
                        workflow={workflow}
                        settings={settings}
                        api={api}
                        isLast={index === workflow.steps.length - 1}
                    />
                </li>)}
            </ol>
        </div>
        <div className="runBar">
            <div className="formButtons">
                {run.status === "running"
                    ? <button className="primary" onClick={() => void api.stopWorkflow()}>Stop</button>
                    : <button className="primary" onClick={() => void api.closeRun()}>Close</button>}
            </div>
        </div>
    </>;
}

function StepResult({step, index, result, workflow, settings, api, isLast}: {
    step: WorkflowStep, index: number, result: StepRun, workflow: Workflow, settings: SettingsInfo, api: Api, isLast: boolean
}) {
    const ref = useRef<HTMLElement>(null);
    const [isOpen, setIsOpen] = useState(isLast);
    const isActive = result.status === "review" || result.pending != null;
    const label = step.name || `Step ${index + 1}`;

    useEffect(() => {
        if (isActive)
            ref.current?.scrollIntoView({block: "nearest"});
    }, [isActive]);

    return <section ref={ref} className={classNames("stepCard", isActive && "active")} aria-label={label}>
        <button className="stepHeader" aria-expanded={isOpen} disabled={result.status !== "done"} onClick={() => setIsOpen(!isOpen)}>
            <span className={classNames("action", result.status === "done" ? "done" : result.status === "failed" && "failed")}>
                {result.status === "running" && <span className="spinner" />}
                {result.status === "done" && <Icon name="check" />}
                {result.status === "failed" && <Icon name="close" />}
            </span>
            <strong>{label}</strong>
            <small>{{waiting: "Waiting", running: "Working", review: "Your turn", done: isOpen ? "Hide" : "Show", failed: "Failed", skipped: "Skipped"}[result.status]}</small>
        </button>
        <Destination step={step} workflow={workflow} settings={settings} />

        {result.status === "running" && result.items.length > 0 && <div className="stepLog">
            {result.items.slice(-6).map((item) => <Message key={item.id} item={item} onLink={(url) => void api.openLink(url)} />)}
        </div>}
        {result.pending != null && <Request
            key={result.pending.id}
            request={result.pending}
            onRespond={(answer) => void api.respondToStep(step.id, result.pending!.id, answer)}
        />}
        {result.status === "review" && <Review text={result.text} onApprove={(text) => void api.approveStep(step.id, text)} />}
        {result.status === "failed" && <p className="formError">{result.text}</p>}
        {result.status === "done" && isOpen && <div className="stepOutput">
            <Markdown text={result.text} onLink={(url) => void api.openLink(url)} />
            <CopyButton text={result.text} />
        </div>}
    </section>;
}

function Review({text: initial, onApprove}: {text: string, onApprove(text: string): void}) {
    const [text, setText] = useState(initial);

    return <div className="review">
        <p>Check this. Nothing goes to later steps until you continue.</p>
        <textarea rows={10} value={text} aria-label="Result to check" maxLength={190_000} onChange={(event) => setText(event.target.value)} />
        <button className="primary" disabled={text.trim() === ""} onClick={() => onApprove(text)}>Continue</button>
    </div>;
}

function CopyButton({text}: {text: string}) {
    const [isCopied, setIsCopied] = useState(false);

    return <button
        className="textButton"
        onClick={() => void navigator.clipboard.writeText(text).then(() => {
            setIsCopied(true);
            setTimeout(() => setIsCopied(false), 1500);
        })}
    >
        {isCopied ? "Copied" : "Copy"}
    </button>;
}
