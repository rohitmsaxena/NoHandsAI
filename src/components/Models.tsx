import {type FormEvent, useEffect, useState} from "react";
import {formatSize, type Remote} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import "./Models.css";
import type {Download, HubFile, HubModel, HubSort, LibraryInfo, SidebarApi, StarredModel} from "../../shared/types.ts";

type Api = Remote<SidebarApi>;
const installCommand = navigator.userAgent.includes("Windows") ? "winget install llama.cpp" : "brew install llama.cpp";
const count = new Intl.NumberFormat("en", {notation: "compact"});

export function Models({library, api}: {library: LibraryInfo, api: Api}) {
    return <div className="models">
        {!library.hasEngine && <section className="notice">
            <strong>One thing to install first</strong>
            <p>Downloaded models run on llama.cpp. Install it from a terminal:</p>
            <code>{installCommand}</code>
            <button className="secondary" onClick={() => void api.checkEngine()}>Check again</button>
        </section>}

        {library.downloads.map((download) => <DownloadRow key={download.id} download={download} api={api} />)}

        {library.installed.length > 0 && <>
            <h2>On this computer</h2>
            {library.installed.map((model) => <div key={model.id} className="modelRow">
                <ModelName id={model.id} canSee={model.canSee} />
                <small>{formatSize(model.size)}{library.loadedModels.includes(model.id) && ", in memory"}</small>
                <button
                    className="iconButton"
                    title="Delete"
                    aria-label={`Delete ${model.id}`}
                    onClick={() => window.confirm(`Delete ${model.id.split("/").at(-1)}? It stays under Starred, where you can download it again.`) &&
                        void api.removeModel(model.id)}
                >
                    <Icon name="trash" />
                </button>
            </div>)}
        </>}

        {library.starred.length > 0 && <>
            <h2>Starred</h2>
            {library.starred.map((model) => <Starred key={model.repo} model={model} library={library} api={api} />)}
        </>}

        <Search library={library} api={api} />
        <Token hasToken={library.hasToken} api={api} />
    </div>;
}

function ModelName({id, canSee}: {id: string, canSee: boolean}) {
    const [owner, ...rest] = id.split("/");
    return <div className="modelName" title={id}>
        <span>{rest.at(-1)!.replace(/\.gguf$/i, "")}{canSee && <span className="sees" title="Can see images"><Icon name="eye" /></span>}</span>
        <small>{owner}</small>
    </div>;
}

function StarButton({repo, canSee, library, api}: {repo: string, canSee: boolean, library: LibraryInfo, api: Api}) {
    const isStarred = library.starred.some((model) => model.repo === repo);
    const name = repo.split("/").at(-1);

    return <button
        className={isStarred ? "iconButton on" : "iconButton"}
        aria-pressed={isStarred}
        title={isStarred ? "Remove star" : "Star"}
        aria-label={isStarred ? `Remove star from ${name}` : `Star ${name}`}
        onClick={() => void api.starModel(repo, canSee, !isStarred)}
    >
        <Icon name="star" filled={isStarred} />
    </button>;
}

/** A starred model, with the versions that were downloaded before. Those that were deleted can be fetched again from here */
function Starred({model, library, api}: {model: StarredModel, library: LibraryInfo, api: Api}) {
    const [isOpen, setIsOpen] = useState(false);
    const isHere = (id: string) => library.installed.some((other) => other.id === id);
    const isComing = (id: string) => library.downloads.some((other) => other.id === id);
    const deleted = model.versions.filter((version) => !isHere(version.id));
    const kept = model.versions.length - deleted.length;

    return <section className="hubModel starred">
        <div className="hubModelTop">
            <button aria-expanded={isOpen} title="Show all versions" onClick={() => setIsOpen(!isOpen)}>
                <ModelName id={model.repo} canSee={model.canSee} />
                <small>{kept > 0 ? "On this computer" : deleted.length > 0 ? "Not on this computer" : "Not downloaded yet"}</small>
            </button>
            <StarButton repo={model.repo} canSee={model.canSee} library={library} api={api} />
        </div>
        {!isOpen && deleted.map((version) => {
            const name = version.id.split("/").at(-1)!.replace(/\.gguf$/i, "");
            return <div key={version.id} className="fileRow">
                <div className="modelName">
                    <span title={name}>{name}</span>
                    <small>{formatSize(version.size)}, deleted from this computer</small>
                </div>
                <button
                    className="iconButton"
                    title={isComing(version.id) ? "Downloading" : "Download again"}
                    aria-label={`Download ${name} again`}
                    disabled={isComing(version.id)}
                    onClick={() => void api.downloadModel(version.id)}
                >
                    <Icon name="download" />
                </button>
            </div>;
        })}
        {isOpen && <Files repo={model.repo} library={library} api={api} />}
    </section>;
}

function DownloadRow({download, api}: {download: Download, api: Api}) {
    const share = download.total === 0 ? 0 : download.received / download.total;
    const status = {
        waiting: "Waiting for the other download",
        downloading: `${formatSize(download.received)} of ${formatSize(download.total)}`,
        checking: "Checking the file",
        failed: download.error
    }[download.status];

    return <section className="download">
        <div className="downloadTop">
            <span>{download.id.split("/").at(-1)}</span>
            {download.status === "failed" && <button className="textButton" onClick={() => void api.downloadModel(download.id)}>Try again</button>}
            <button className="iconButton" title="Cancel" aria-label={`Cancel ${download.id}`} onClick={() => void api.cancelDownload(download.id)}>
                <Icon name="close" />
            </button>
        </div>
        {download.status !== "failed" && <progress value={share} />}
        <small className={download.status === "failed" ? "formError" : undefined}>{status}</small>
    </section>;
}

function Search({library, api}: {library: LibraryInfo, api: Api}) {
    const [query, setQuery] = useState("");
    const [onlyVision, setOnlyVision] = useState(false);
    const [sort, setSort] = useState<HubSort>("downloads");
    const [models, setModels] = useState<HubModel[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [openRepo, setOpenRepo] = useState<string | null>(null);

    useEffect(() => {
        let isCurrent = true;
        const timer = setTimeout(async () => {
            const result = await api.searchModels(query, onlyVision, sort).catch(() => ({ok: false, error: "Something went wrong."}) as const);
            if (!isCurrent)
                return;

            setError(result.ok ? null : result.error);
            setModels(result.ok ? result.value : []);
        }, 350);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [query, onlyVision, sort]);

    return <>
        <h2>Hugging Face</h2>
        <input
            type="search"
            className="searchBox"
            value={query}
            placeholder="Search models"
            aria-label="Search Hugging Face"
            onChange={(event) => setQuery(event.target.value)}
        />
        <div className="filters">
            <label className="filter">
                <input type="checkbox" checked={onlyVision} onChange={(event) => setOnlyVision(event.target.checked)} />
                Can see images (needed for browsing)
            </label>
            <select aria-label="Order" value={sort} onChange={(event) => setSort(event.target.value as HubSort)}>
                <option value="downloads">Most downloaded</option>
                <option value="likes">Most liked</option>
                <option value="trendingScore">Trending</option>
                <option value="createdAt">Newest</option>
            </select>
        </div>
        {error != null && <p className="formError" role="alert">{error}</p>}
        {models == null && <p className="quiet">Loading…</p>}
        {models?.length === 0 && error == null && <p className="quiet">Nothing found. Only GGUF models are shown, because those run here.</p>}
        {models?.map((model) => <section key={model.repo} className="hubModel">
            <div className="hubModelTop">
                <button aria-expanded={openRepo === model.repo} onClick={() => setOpenRepo(openRepo === model.repo ? null : model.repo)}>
                    <ModelName id={model.repo} canSee={model.canSee} />
                    <small>{count.format(model.downloads)} downloads, {count.format(model.likes)} likes</small>
                </button>
                <StarButton repo={model.repo} canSee={model.canSee} library={library} api={api} />
            </div>
            {openRepo === model.repo && <Files repo={model.repo} library={library} api={api} />}
        </section>)}
    </>;
}

function Files({repo, library, api}: {repo: string, library: LibraryInfo, api: Api}) {
    const [files, setFiles] = useState<HubFile[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let isCurrent = true;
        api.listFiles(repo).then((result) => {
            if (!isCurrent)
                return;

            if (result.ok)
                setFiles(result.value);
            else
                setError(result.error);
        }, () => setError("Something went wrong."));

        return () => {
            isCurrent = false;
        };
    }, [repo]);

    // The largest version that fits, but not the full-size ones: they're twice as big as Q8 for almost no gain
    const suggested = files?.filter((file) => file.fits && !/b?f(16|32)/i.test(file.name)).at(-1);

    return <div className="files">
        {error != null && <p className="formError" role="alert">{error}</p>}
        {files == null && error == null && <p className="quiet">Loading…</p>}
        {files?.map((file) => {
            const isTaken = [...library.installed, ...library.downloads].some((other) => other.id === file.id);
            return <div key={file.id} className="fileRow">
                <div className="modelName">
                    <span title={file.name}>{file.name}</span>
                    <small>{formatSize(file.size)}{file === suggested ? ", best fit for this computer" : file.fits ? "" : ", may need more memory than you have"}</small>
                </div>
                <button
                    className="iconButton"
                    title={isTaken ? "Already here" : "Download"}
                    aria-label={`Download ${file.name}`}
                    disabled={isTaken}
                    onClick={() => void api.downloadModel(file.id)}
                >
                    <Icon name={isTaken ? "check" : "download"} />
                </button>
            </div>;
        })}
        <button className="textButton" onClick={() => void api.openLink(`https://huggingface.co/${repo}`)}>Open on Hugging Face</button>
    </div>;
}

function Token({hasToken, api}: {hasToken: boolean, api: Api}) {
    const [token, setToken] = useState("");
    const [error, setError] = useState<string | null>(null);

    const save = async (event: FormEvent) => {
        event.preventDefault();
        const result = await api.setHubToken(token);
        setError(result.ok ? null : result.error);
        if (result.ok)
            setToken("");
    };

    return <form className="providerForm token" onSubmit={save}>
        <label>
            Access token, only for models that ask you to accept terms
            <input
                type="password"
                value={token}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
                placeholder={hasToken ? "Saved. Enter a new one to replace it" : ""}
            />
        </label>
        {error != null && <p className="formError" role="alert">{error}</p>}
        <div className="formButtons">
            <button className="secondary" disabled={token.trim() === ""}>Save token</button>
            {hasToken && <button type="button" className="secondary" onClick={() => void api.setHubToken("")}>Remove token</button>}
        </div>
    </form>;
}
