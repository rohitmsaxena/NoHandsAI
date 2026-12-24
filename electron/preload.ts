import {contextBridge, ipcRenderer} from "electron";

// The only thing the UI views can reach. Websites open in views without a preload script, so they get nothing.
contextBridge.exposeInMainWorld("nohands", {
    call: (method: string, args: unknown[]) => ipcRenderer.invoke("ui:call", method, args),
    onState: (listener: (state: unknown) => void) => {
        ipcRenderer.on("ui:state", (_event, state) => listener(state));
    }
});
