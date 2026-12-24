import {WebContentsView} from "electron";
import type {Point} from "./human.ts";

const size = 40;
const tip = 10;

const page = `<!doctype html><style>
    html, body {margin: 0; background: transparent; overflow: hidden}
    svg {position: absolute; left: ${tip - 3}px; top: ${tip - 2}px; filter: drop-shadow(0 1px 2px rgb(0 0 0 / .45))}
    i {position: absolute; left: 0; top: 0; width: ${tip * 2}px; height: ${tip * 2}px; border-radius: 50%; background: #0f766e; opacity: 0}
    i.press {animation: press .35s ease-out}
    @keyframes press {from {opacity: .7; transform: scale(.3)} to {opacity: 0; transform: scale(1)}}
</style><i></i><svg width="20" height="24" viewBox="0 0 20 24">
    <path d="M3 2v17l4.6-4.2 2.9 6.6 3-1.3-2.9-6.5H17z" fill="#0f766e" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

/** The agent's visible mouse pointer. It's a tiny view above the page, so websites can't see or change it */
export class AgentCursor {
    public readonly view: WebContentsView;
    private origin: Point = {x: 0, y: 0};
    private position: Point = {x: 0, y: 0};

    public constructor() {
        this.view = new WebContentsView({webPreferences: {sandbox: true, contextIsolation: true, nodeIntegration: false}});
        this.view.setBackgroundColor("#00000000");
        this.view.setVisible(false);
        this.view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`)
            .catch((error) => console.error("Could not load the agent cursor", error));
    }

    /** Sets where the page's top left corner is inside the window */
    public setOrigin(origin: Point) {
        this.origin = origin;
        this.place();
    }

    public moveTo(position: Point) {
        this.position = position;
        this.place();
    }

    public press() {
        this.view.webContents.executeJavaScript(`{
            const dot = document.querySelector("i");
            dot.classList.remove("press");
            void dot.offsetWidth;
            dot.classList.add("press");
        }`).catch(() => undefined);
    }

    private place() {
        this.view.setBounds({
            x: Math.round(this.origin.x + this.position.x) - tip,
            y: Math.round(this.origin.y + this.position.y) - tip,
            width: size,
            height: size
        });
    }
}
