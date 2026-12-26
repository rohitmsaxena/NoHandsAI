import fs from "node:fs";
import path from "node:path";
import {type DownloadItem, type Session, shell} from "electron";
import type {FileDownload} from "../../shared/types.ts";

const maxListed = 30;

/** Saves what pages download to the Downloads folder, without a dialog for each file, and keeps a list for the toolbar */
export class Downloads {
    private readonly folder: () => string;
    private readonly onChange: () => void;
    private readonly items = new Map<string, DownloadItem>();
    private files: FileDownload[] = [];
    private nextId = 1;

    public constructor(session: Session, folder: () => string, onChange: () => void) {
        this.folder = folder;
        this.onChange = onChange;
        session.on("will-download", (_event, item) => this.start(item));
    }

    public get list(): readonly FileDownload[] {
        return this.files;
    }

    public cancel(id: string) {
        this.items.get(id)?.cancel();
    }

    /** Shows the file in its folder. Opening it is left to the user, since a download can be a program */
    public show(id: string) {
        const file = this.files.find((item) => item.id === id);
        if (file?.status === "done" && fs.existsSync(file.path))
            shell.showItemInFolder(file.path);
    }

    /** Forgets the downloads that are over. The files stay */
    public clear() {
        this.files = this.files.filter((file) => file.status === "running");
        this.onChange();
    }

    public cancelAll() {
        for (const item of this.items.values())
            item.cancel();
    }

    private start(item: DownloadItem) {
        const id = String(this.nextId++);
        const target = freePath(this.folder(), item.getFilename());
        item.setSavePath(target);
        this.items.set(id, item);
        const file: FileDownload = {
            id, name: path.basename(target), path: target, received: 0, total: item.getTotalBytes(), status: "running"
        };
        this.files = [...this.files, file].slice(-maxListed);
        this.onChange();

        const update = (values: Partial<FileDownload>) => {
            this.files = this.files.map((file) => (file.id === id ? {...file, ...values} : file));
            this.onChange();
        };
        item.on("updated", () => update({received: item.getReceivedBytes(), total: item.getTotalBytes()}));
        item.once("done", (_event, state) => {
            this.items.delete(id);
            update({received: item.getReceivedBytes(), status: state === "completed" ? "done" : state === "cancelled" ? "cancelled" : "failed"});
        });
    }
}

/** A path in the folder that isn't taken: "report.pdf", then "report (1).pdf" */
export function freePath(folder: string, fileName: string, exists: (file: string) => boolean = fs.existsSync) {
    // Only the name is used, so a download can't choose where it lands
    const safe = path.basename(fileName.replace(/[\\/:*?"<>|\0]/g, "_")).replace(/^\.+/, "") || "download";
    const {name, ext} = path.parse(safe);

    for (let count = 0; ; count++) {
        const candidate = path.join(folder, count === 0 ? safe : `${name} (${count})${ext}`);
        if (!exists(candidate))
            return candidate;
    }
}
