import {readJson, writeJson} from "../store.ts";
import {isWebUrl} from "./address.ts";
import type {Bookmark} from "../../shared/types.ts";

export class Bookmarks {
    private readonly filePath: string;
    private items: Bookmark[];

    public constructor(filePath: string) {
        this.filePath = filePath;

        const saved = readJson(filePath);
        this.items = Array.isArray(saved)
            ? saved.filter((item): item is Bookmark => (
                typeof item?.url === "string" && typeof item?.title === "string" && isWebUrl(item.url)
            ))
            : [];
    }

    public get list(): readonly Bookmark[] {
        return this.items;
    }

    public has(url: string) {
        return this.items.some((item) => item.url === url);
    }

    public toggle(url: string, title: string) {
        if (this.has(url))
            this.remove(url);
        else if (isWebUrl(url) && url !== "about:blank") {
            this.items = [...this.items, {url, title: title || url}];
            writeJson(this.filePath, this.items);
        }
    }

    public remove(url: string) {
        this.items = this.items.filter((item) => item.url !== url);
        writeJson(this.filePath, this.items);
    }
}
