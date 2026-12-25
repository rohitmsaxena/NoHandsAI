import {clipboard, Menu, type MenuItemConstructorOptions, type WebContents} from "electron";
import {isWebUrl} from "./address.ts";

export type ContextMenuActions = {
    /** False while the agent is using the page: its right-clicks are for the page, and a menu would be in its way */
    isAllowed(): boolean,
    openInNewTab(url: string): void,
    search(text: string): void,
    popup(menu: Menu): void
};

/** The menu for a right-click in a page. Electron has none of its own */
export function setupContextMenu(contents: WebContents, actions: ContextMenuActions) {
    contents.on("context-menu", (_event, params) => {
        if (!actions.isAllowed())
            return;

        const {editFlags} = params;
        const selection = params.selectionText.trim();
        const hasLink = params.linkURL !== "" && isWebUrl(params.linkURL);
        const hasImage = params.mediaType === "image" && isWebUrl(params.srcURL);
        const history = contents.navigationHistory;
        const sections: MenuItemConstructorOptions[][] = [];

        if (hasLink)
            sections.push([
                {label: "Open Link in New Tab", click: () => actions.openInNewTab(params.linkURL)},
                {label: "Copy Link", click: () => clipboard.writeText(params.linkURL)}
            ]);

        if (hasImage)
            sections.push([
                {label: "Open Image in New Tab", click: () => actions.openInNewTab(params.srcURL)},
                {label: "Save Image", click: () => contents.downloadURL(params.srcURL)},
                {label: "Copy Image", click: () => contents.copyImageAt(params.x, params.y)}
            ]);

        if (params.isEditable) {
            sections.push([
                ...params.dictionarySuggestions.slice(0, 5).map((word) => ({label: word, click: () => contents.replaceMisspelling(word)})),
                ...(params.dictionarySuggestions.length > 0 ? [{type: "separator"} as const] : []),
                {label: "Cut", enabled: editFlags.canCut, click: () => contents.cut()},
                {label: "Copy", enabled: editFlags.canCopy, click: () => contents.copy()},
                {label: "Paste", enabled: editFlags.canPaste, click: () => contents.paste()},
                {label: "Select All", enabled: editFlags.canSelectAll, click: () => contents.selectAll()}
            ]);
        } else if (selection !== "") {
            const short = selection.length > 30 ? `${selection.slice(0, 29)}…` : selection;
            sections.push([
                {label: "Copy", click: () => contents.copy()},
                {label: `Search Google for “${short}”`, click: () => actions.search(selection.slice(0, 500))}
            ]);
        }

        if (!hasLink && !hasImage && !params.isEditable && selection === "")
            sections.push([
                {label: "Back", enabled: history.canGoBack(), click: () => history.goBack()},
                {label: "Forward", enabled: history.canGoForward(), click: () => history.goForward()},
                {label: "Reload", click: () => contents.reload()}
            ]);

        sections.push([{label: "Inspect", click: () => contents.inspectElement(params.x, params.y)}]);
        actions.popup(Menu.buildFromTemplate(
            sections.flatMap((section, index) => (index === 0 ? section : [{type: "separator"} as const, ...section]))
        ));
    });
}
