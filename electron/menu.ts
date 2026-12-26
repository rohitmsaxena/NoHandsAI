import {Menu, type MenuItemConstructorOptions} from "electron";
import type {BrowserWindow} from "./window.ts";

export function setupMenu(getWindow: () => BrowserWindow | null, openWindow: () => void) {
    const run = (action: (window: BrowserWindow) => void) => () => {
        const window = getWindow();
        if (window != null)
            action(window);
    };
    const zoom = (step: number) => run((window) => {
        const contents = window.activeContents;
        contents?.setZoomLevel(step === 0 ? 0 : Math.max(-3, Math.min(5, contents.getZoomLevel() + step)));
    });
    const isMac = process.platform === "darwin";

    const clearData: MenuItemConstructorOptions = {
        label: "Clear Browsing Data…", accelerator: "CmdOrCtrl+Shift+Backspace", click: run((window) => void window.clearBrowsingData())
    };

    const template: MenuItemConstructorOptions[] = [
        ...(isMac ? [{
            role: "appMenu",
            submenu: [
                {role: "about"}, {type: "separator"}, clearData, {type: "separator"}, {role: "services"}, {type: "separator"},
                {role: "hide"}, {role: "hideOthers"}, {role: "unhide"}, {type: "separator"}, {role: "quit"}
            ]
        } as MenuItemConstructorOptions] : []),
        {
            label: "File",
            submenu: [
                {label: "New Tab", accelerator: "CmdOrCtrl+T", click: () => (getWindow() == null ? openWindow() : getWindow()!.newTab())},
                {label: "Close Tab", accelerator: "CmdOrCtrl+W", click: run((window) => window.closeActiveTab())},
                {label: "Reopen Closed Tab", accelerator: "CmdOrCtrl+Shift+T", click: run((window) => window.reopenClosedTab())},
                {label: "Go to Address", accelerator: "CmdOrCtrl+L", click: run((window) => window.focusAddress())},
                {type: "separator"},
                ...(isMac ? [] : [clearData, {type: "separator"} as const]),
                isMac ? {label: "Close Window", accelerator: "Cmd+Shift+W", click: run((window) => window.close())} : {role: "quit"}
            ]
        },
        {
            label: "Edit",
            submenu: [
                {role: "undo"}, {role: "redo"}, {type: "separator"}, {role: "cut"}, {role: "copy"}, {role: "paste"},
                {role: "pasteAndMatchStyle"}, {role: "delete"}, {role: "selectAll"}, {type: "separator"},
                {id: "find", label: "Find in Page", accelerator: "CmdOrCtrl+F", click: run((window) => window.openFind())}
            ]
        },
        {
            label: "View",
            submenu: [
                {label: "Reload", accelerator: "CmdOrCtrl+R", click: run((window) => window.activeContents?.reload())},
                {
                    label: "Reload Without Cache", accelerator: "CmdOrCtrl+Shift+R",
                    click: run((window) => window.activeContents?.reloadIgnoringCache())
                },
                {type: "separator"},
                {label: "Zoom In", accelerator: "CmdOrCtrl+=", click: zoom(0.5)},
                {label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: zoom(-0.5)},
                {label: "Actual Size", accelerator: "CmdOrCtrl+0", click: zoom(0)},
                {type: "separator"},
                {label: "Show or Hide Agent", accelerator: "CmdOrCtrl+Shift+A", click: run((window) => window.toggleSidebar())},
                {
                    label: "Developer Tools", accelerator: isMac ? "Alt+Cmd+I" : "Ctrl+Shift+I",
                    click: run((window) => window.activeContents?.toggleDevTools())
                }
            ]
        },
        {
            label: "Tabs",
            submenu: [
                {label: "Back", accelerator: isMac ? "Cmd+[" : "Alt+Left", click: run(({tabs}) => tabs.active && tabs.goBack(tabs.active))},
                {
                    label: "Forward", accelerator: isMac ? "Cmd+]" : "Alt+Right",
                    click: run(({tabs}) => tabs.active && tabs.goForward(tabs.active))
                },
                {type: "separator"},
                {label: "Next Tab", accelerator: "Ctrl+Tab", click: run(({tabs}) => tabs.cycle(1))},
                {label: "Previous Tab", accelerator: "Ctrl+Shift+Tab", click: run(({tabs}) => tabs.cycle(-1))},
                // Cmd+1 to Cmd+8 pick a tab by its place, and Cmd+9 the last one
                ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((place): MenuItemConstructorOptions => ({
                    label: place === 9 ? "Last Tab" : `Tab ${place}`,
                    accelerator: `CmdOrCtrl+${place}`,
                    visible: false,
                    acceleratorWorksWhenHidden: true,
                    click: run(({tabs}) => tabs.activateAt(place - 1, place === 9))
                })),
                {type: "separator"},
                {label: "Add Tab to New Group", click: run((window) => window.groupActiveTab())},
                {type: "separator"},
                {label: "Bookmark This Page", accelerator: "CmdOrCtrl+D", click: run((window) => window.toggleBookmark())}
            ]
        },
        {role: "windowMenu"}
    ];

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
