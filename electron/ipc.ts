import {ipcMain, type WebContents} from "electron";
import {isSafeArgument} from "./ipcArguments.ts";

type Handlers = Record<string, (...args: any[]) => unknown>;

const registered = new Map<number, Handlers>();

/** Gives one UI view its own set of calls. Every other sender, including any website, is refused */
export function registerUi(contents: WebContents, handlers: Handlers) {
    const {id} = contents;
    registered.set(id, handlers);
    contents.once("destroyed", () => registered.delete(id));
}

export function startIpc() {
    ipcMain.handle("ui:call", (event, method: unknown, args: unknown) => {
        const handlers = registered.get(event.sender.id);
        const isTopFrame = event.senderFrame != null && event.senderFrame === event.sender.mainFrame;

        if (handlers == null || !isTopFrame || typeof method !== "string" || !Object.hasOwn(handlers, method))
            throw new Error("Not allowed");
        if (!Array.isArray(args) || !args.every(isSafeArgument))
            throw new Error("Invalid arguments");

        return handlers[method]!(...args);
    });
}
