// Runs the built app against local test pages and a stand-in model server.
// The stand-in has no access to the page. It finds its targets by looking for colors in the screenshots it's sent.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {_electron as electron} from "playwright-core";
import electronPath from "electron";

const root = path.join(import.meta.dirname, "..");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nohandsai-e2e-"));
const shots = process.env.E2E_SCREENSHOTS;
if (shots) fs.mkdirSync(shots, {recursive: true});
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 *
 * @param check
 * @param message
 * @param timeout
 */
async function until(check, message, timeout = 20_000) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch (error) {
            last = error;
        }
        await wait(60);
    }
    throw new Error(`Timed out: ${message}${last ? ` (${last.message})` : ""}`);
}

// ---- Test pages ----
const recorder = `<script>
    window.log = [];
    for (const type of ["mousemove", "mousedown", "mouseup", "click", "dblclick", "keydown", "keyup", "input", "wheel", "change", "contextmenu"])
        addEventListener(type, (event) => log.push({type, x: event.clientX, y: event.clientY, key: event.key, data: event.data,
            trusted: event.isTrusted, buttons: event.buttons, time: performance.now(), target: event.target.id}), true);
</script>`;
const page = (title, body) => `<!doctype html><meta name=viewport content="width=device-width"><title>${title}</title>
    <style>body{margin:0;font:16px sans-serif;background:#fff;height:3000px}</style>${recorder}${body}`;
const pages = {
    "/": () => page("Form", `
        <input id=name style="position:absolute;left:137px;top:161px;width:300px;height:40px;background:rgb(255,0,0);border:0;font-size:20px">
        <button id=go style="position:absolute;left:611px;top:433px;width:90px;height:44px;background:rgb(0,0,255);border:0"
            onclick="document.title='Sent: '+document.getElementById('name').value"></button>`),
    "/select": () => page("Select", `<style>option{background:#fff;color:#fff;height:40px} option:nth-child(3){background:rgb(0,0,255)}</style>
        <select id=pick style="position:absolute;left:200px;top:100px;width:220px;height:40px;background:rgb(255,0,0);color:rgb(255,0,0);border:0">
        <option>One<option>Two<option>Three</select>`),
    "/popup": () => page("Opener", `<a id=link target=_blank href="/child" rel=opener
        style="position:absolute;left:300px;top:200px;width:120px;height:60px;background:rgb(255,0,0)"></a>`),
    "/child": () => page("Child", `<button style="position:absolute;left:100px;top:300px;width:90px;height:44px;background:rgb(0,0,255);border:0"
        onclick="document.title='Child clicked, opener '+(opener?'kept':'lost')"></button>`),
    "/frame": (port) => page("Frame", `<iframe id=f src="http://127.0.0.1:${port}/inner" style="position:absolute;left:90px;top:120px;width:500px;height:300px;border:0"></iframe>
        <script>addEventListener("message", (event) => document.title = "Frame: " + event.data)</script>`),
    "/inner": () => `<!doctype html><body style="margin:0;background:#fff"><input style="position:absolute;left:50px;top:60px;width:200px;height:40px;background:rgb(255,0,0);border:0"
        oninput="parent.postMessage(this.value, '*')">`,
    "/file": () => page("File", `<input type=file id=up style="position:absolute;left:0;top:0;opacity:0;width:1px"><label for=up
        style="position:absolute;left:200px;top:200px;width:120px;height:60px;background:rgb(255,0,0)"></label>`),
    "/dialog": () => page("Dialog", `<button style="position:absolute;left:200px;top:200px;width:120px;height:60px;background:rgb(255,0,0);border:0"
        onclick="setTimeout(()=>{alert('hi');document.title='Alert closed'},50)"></button>`),
    "/scroll": () => page("Scroll", "<div style=\"position:absolute;top:1400px;left:200px;width:100px;height:60px;background:rgb(0,0,255)\" onclick=\"document.title='Found below'\"></div>"),
    "/find": () => page("Find", "<p>A needle here, a needle there, and one more needle at the end.</p>"),
    "/spa": () => page("SPA", "<button id=b onclick=\"history.pushState({},'','/spa/two')\">x</button><script>window.loads=(window.loads||0)+1</script>"),
    "/hostile": () => page("Hostile", `<script>
        window.found = {ipc: typeof window.nohands, node: typeof window.require, process: typeof window.process};
        Notification.requestPermission().then((value) => found.notify = value);
    </script>`)
};
let cachedHits = 0;
const site = http.createServer((request, response) => {
    const {pathname} = new URL(request.url, "http://x");
    if (pathname === "/file.bin") {
        response.setHeader("content-disposition", "attachment; filename=\"report.txt\"");
        response.setHeader("content-type", "application/octet-stream");
        return response.end(Buffer.alloc(50_000, 65));
    }
    if (pathname === "/cookie") {
        // Says whether the browser brought back the cookie from an earlier visit
        const isKnown = /seen=1/.test(request.headers.cookie ?? "");
        response.setHeader("set-cookie", "seen=1; Max-Age=3600; Path=/");
        response.setHeader("content-type", "text/html");
        return response.end(page(`Cookie: ${isKnown ? "returned" : "new"}`, "<script src=/cached.js></script>"));
    }
    if (pathname === "/cached.js") {
        cachedHits++;
        response.setHeader("cache-control", "max-age=3600");
        response.setHeader("content-type", "text/javascript");
        return response.end("window.cached = true;");
    }

    const make = pages[pathname] ?? pages["/spa"];
    response.setHeader("content-type", "text/html");
    response.end(make(site.address().port));
});
await new Promise((resolve) => site.listen(0, resolve));
const port = site.address().port;
const origin = `http://localhost:${port}`;

// ---- Stand-in model ----
let plan = [];
const requests = [];
const seen = [];

/**
 *
 * @param messages
 * @param color
 */
function findColor(messages, color) {
    const images = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((part) => part.type === "image_url");
    const data = images.at(-1).image_url.url.split(",")[1];
    const file = path.join(profile, "seen.jpg");
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    if (shots) fs.copyFileSync(file, path.join(shots, `model-sees-${seen.length}.jpg`));
    const [width, height] = execFileSync("identify", ["-format", "%w %h", file]).toString()
        .split(" ")
        .map(Number);
    const pixels = execFileSync("convert", [file, "-depth", "8", "rgb:-"], {maxBuffer: 1e8});
    let [count, sumX, sumY] = [0, 0, 0];
    for (let index = 0; index < pixels.length; index += 3) {
        if (color.every((value, channel) => Math.abs(pixels[index + channel] - value) < 40)) {
            count++;
            sumX += (index / 3) % width;
            sumY += Math.floor(index / 3 / width);
        }
    }
    assert(count > 50, `color ${color} isn't in the screenshot`);
    const position = {x: sumX / count, y: sumY / count};
    seen.push({width, height, ...position});
    return {...position, width, height, share: count / (width * height)};
}
const red = [255, 0, 0];
const blue = [0, 0, 255];
const model = http.createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/models") return response.end(JSON.stringify({data: [{id: "test-vl"}, {id: "other"}]}));

    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    try {
        const step = plan.shift();
        const action = typeof step === "function" ? step(parsed.messages) : step ?? "Done.";
        const message = typeof action === "string"
            ? {role: "assistant", content: action}
            : {role: "assistant", content: "", tool_calls: [{id: `c${requests.length}`, type: "function", function: {name: action[0], arguments: JSON.stringify(action[1] ?? {})}}]};
        response.end(JSON.stringify({choices: [{message}]}));
    } catch (error) {
        response.statusCode = 400;
        response.end(JSON.stringify({error: {message: `stand-in: ${error.message}`}}));
    }
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

// ---- A second model server, standing in for a hosted model. The app treats names ending in "cloud" as hosted ----
const hostedRequests = [];
const hosted = http.createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/models") return response.end(JSON.stringify({data: [{id: "big:cloud"}]}));
    let body = "";
    for await (const chunk of request) body += chunk;
    hostedRequests.push(body);
    response.end(JSON.stringify({choices: [{message: {content: "[NAME_1] wants a refund."}}]}));
});
await new Promise((resolve) => hosted.listen(0, "127.0.0.1", resolve));

// ---- Stand-in for Hugging Face, which keeps its files on another server ----
// Set E2E_LLAMA_SERVER and E2E_GGUF to use the real llama.cpp. Otherwise a small script takes its place
const bin = path.join(profile, "bin");
fs.mkdirSync(bin);
if (process.env.E2E_LLAMA_SERVER) fs.symlinkSync(process.env.E2E_LLAMA_SERVER, path.join(bin, "hidden"));
else fs.writeFileSync(path.join(bin, "hidden"), `#!${process.execPath}
    const args = process.argv;
    const port = args[args.indexOf("--port") + 1];
    require("node:http").createServer((request, response) => {
        if (request.url === "/health") return response.end("{}");
        if (request.headers.authorization !== "Bearer " + process.env.LLAMA_API_KEY) { response.statusCode = 401; return response.end("{}"); }
        response.end(JSON.stringify({choices: [{message: {content: "local answer"}}]}));
    }).listen(port, "127.0.0.1");`, {mode: 0o755});
const modelFile = process.env.E2E_GGUF ? fs.readFileSync(process.env.E2E_GGUF) : Buffer.alloc(3_000_000, 7);
const storageHeaders = [];
const storage = http.createServer((request, response) => {
    storageHeaders.push(request.headers);
    const start = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
    response.statusCode = start > 0 ? 206 : 200;
    response.setHeader("content-length", modelFile.length - start);
    // The first attempt breaks off halfway
    if (storageHeaders.length === 1) response.write(modelFile.subarray(0, 1_000_000), () => setTimeout(() => response.destroy(), 200));
    else response.end(modelFile.subarray(start));
});
await new Promise((resolve) => storage.listen(0, resolve));
const hub = http.createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    if (url.pathname === "/api/whoami-v2") response.end("{}");
    else if (url.pathname === "/api/models")
        response.end(JSON.stringify([{id: "tests/Tiny-GGUF", downloads: 3172499, likes: 249, tags: ["gguf"]}, {id: "tests/Tiny-VL-GGUF", downloads: 985876, likes: 94, tags: ["gguf", "image-text-to-text"]}]
            .filter((item) => item.id.toLowerCase().includes(url.searchParams.get("search").toLowerCase()))));
    else if (url.pathname.startsWith("/api/models/"))
        response.end(JSON.stringify([{type: "file", path: "Tiny-Q4_K_M.gguf", size: modelFile.length, lfs: {oid: createHash("sha256").update(modelFile)
            .digest("hex"), size: modelFile.length}},
        {type: "file", path: "Tiny-F16.gguf", size: 9e12, lfs: {oid: "0".repeat(64), size: 9e12}}]));
    else {
        response.statusCode = 302;
        response.setHeader("location", `http://127.0.0.1:${storage.address().port}/blob`);
        response.end();
    }
});
await new Promise((resolve) => hub.listen(0, resolve));

// ---- App ----
// Kept from the start, because the handle is gone once the app has quit
const environment = {...process.env};
for (const name of Object.keys(environment)) if (/proxy/i.test(name)) delete environment[name];
environment.NOHANDS_HUB_URL = `http://localhost:${hub.address().port}`;
environment.PATH = `${bin}${path.delimiter}${environment.PATH}`;
environment.NOHANDS_ENGINE_FOLDER = bin;
// Stands in for Python with MLX: it makes an environment, "trains" by writing the files MLX writes, and serves a model
fs.writeFileSync(path.join(bin, "python"), `#!${process.execPath}\n${fs.readFileSync(path.join(import.meta.dirname, "fake-python.cjs"), "utf8")}`, {mode: 0o755});
environment.NOHANDS_PYTHON = path.join(bin, "python");
environment.NOHANDS_TRAINING = "1";
const downloadsFolder = path.join(profile, "downloads");
fs.mkdirSync(downloadsFolder);
environment.NOHANDS_DOWNLOADS = downloadsFolder;
const launchOptions = {
    executablePath: electronPath,
    // Screens with a wide color range would otherwise change the colors that the stand-in model looks for.
    // On a Mac, saving a key would stop to ask for the keychain, so the tests get a stand-in for it
    args: [root, `--user-data-dir=${profile}`, "--force-color-profile=srgb", "--use-mock-keychain", ...(process.env.E2E_SCALE ? [`--force-device-scale-factor=${process.env.E2E_SCALE}`] : []), ...(process.getuid?.() === 0 ? ["--no-sandbox"] : [])],
    env: environment
};
const app = await electron.launch(launchOptions);
const appProcess = app.process();
const appLog = [];
appProcess.stderr.on("data", (data) => appLog.push(String(data)));
appProcess.stdout.on("data", (data) => appLog.push(String(data)));
const view = (name) => until(() => app.context().pages()
    .find((item) => item.url().endsWith(`/dist/${name}.html`)), `${name} view`);
const toolbar = await view("index");
const sidebar = await view("sidebar");
const uiErrors = [];
for (const ui of [toolbar, sidebar]) ui.setDefaultTimeout(8000);
for (const ui of [toolbar, sidebar]) ui.on("console", (message) => message.type() === "error" && uiErrors.push(message.text()));

const browser = () => toolbar.evaluate(() => window.nohands.call("getState", []));
const agent = () => sidebar.evaluate(() => window.nohands.call("getState", []));
const active = async () => {
    const state = await browser();
    return state.tabs.find((tab) => tab.id === state.activeTabId);
};
/**
 * Runs code in a website's tab, only to check what happened there
 * @param pathname
 * @param code
 */
const inPage = (pathname, code) => app.evaluate(async ({webContents}, {url, code}) => {
    const contents = webContents.getAllWebContents().find((item) => item.getURL() === url);
    if (contents == null) throw new Error(`No tab at ${url}`);
    return await contents.executeJavaScript(code);
}, {url: origin + pathname, code});
/** Waits until the toolbar shows the tab that's active, so that what's typed next goes to that tab's address bar */
const shown = () => until(async () => await toolbar.getByLabel("Address").getAttribute("data-tab") === (await browser()).activeTabId, "the active tab");
const open = async (pathname) => {
    const address = toolbar.getByLabel("Address");
    await shown();
    await address.click();
    await address.fill(origin + pathname);
    await address.press("Enter");
    await until(async () => {
        const tab = await active();
        return tab.url === origin + pathname && !tab.isLoading;
    }, `open ${pathname}`);
};
const ask = async (text, steps, {finish = true} = {}) => {
    plan = steps;
    // The sidebar hears that the last task ended a moment after it did, and ignores a message sent before that
    await sidebar.getByRole("button", {name: "Send"}).waitFor();
    await sidebar.getByRole("textbox", {name: "Message"}).fill(text);
    await sidebar.getByRole("textbox", {name: "Message"}).press("Enter");
    if (finish) {
        await until(async () => {
            const state = await agent();
            return state.status === "idle" && state.items.length > 0 && state.items.at(-1).type !== "user";
        }, "agent to finish", 60_000);
        const problem = (await agent()).items.findLast((item) => item.type === "user" || item.type === "error");
        assert.notEqual(problem.type, "error", problem.text);
    }
};
const capture = async (name) => {
    if (!shots) return;
    // Only X11 can take a picture of the whole window from outside. Elsewhere the toolbar and sidebar are saved by themselves
    if (process.platform === "linux") execFileSync("import", ["-window", "root", path.join(shots, `${name}.png`)]);
    else for (const [part, ui] of [["toolbar", toolbar], ["sidebar", sidebar]]) await ui.screenshot({path: path.join(shots, `${name}-${part}.png`)});
};
const only = process.env.E2E_ONLY;
/**
 *
 * @param name
 * @param run
 */
async function test(name, run) {
    if (only && !new RegExp(only).test(name)) return;
    try {
        await run();
        results.push([true, name]);
        console.log(`ok    ${name}`);
    } catch (error) {
        results.push([false, name]);
        console.log(`FAIL  ${name}\n      ${error.stack}`);
        console.log("      tabs", JSON.stringify((await browser().catch(() => null))?.tabs?.map((tab) => [tab.title, tab.url, tab.isLoading, tab.dialog?.kind])));
        console.log("      requests", requests.length, "items", JSON.stringify((await agent().catch(() => null))?.items?.slice(-4)));
        await capture(`fail-${results.length}`).catch(() => undefined);
        await sidebar.evaluate(() => window.nohands.call("stop", [])).catch(() => undefined);
        await wait(300);
    }
}

await test("opens addresses typed in the address bar", async () => {
    await capture("start");
    await open("/");
    assert.equal((await active()).title, "Form");
});

await test("connects to a model on this computer", async () => {
    await sidebar.getByRole("button", {name: "On this computer"}).click();
    await sidebar.getByRole("textbox", {name: "Address"}).fill("127.0.0.1:1");
    await sidebar.getByRole("button", {name: "Connect", exact: true}).click();
    await sidebar.getByRole("alert").waitFor();
    assert.match(await sidebar.getByRole("alert").textContent(), /Couldn't reach/);
    await capture("settings");
    await sidebar.getByRole("textbox", {name: "Address"}).fill(`127.0.0.1:${model.address().port}`);
    await sidebar.getByRole("button", {name: "Connect", exact: true}).click();
    await sidebar.getByRole("textbox", {name: "Message"}).waitFor();
    assert.equal((await agent()).settings.providers.local.model, "test-vl");
    // Typing slips are on unless turned off. The tests that count keys need exact typing
    assert.equal((await agent()).settings.typingMistakes, true);
    await sidebar.evaluate(() => window.nohands.call("setTypingMistakes", [false]));
});

await test("finds things by sight, moves the mouse there and types one character at a time", async () => {
    const text = "Hi there, Zoë! 5% off 👍🏽";
    await ask("Fill in the form", [
        ["screenshot"],
        (messages) => ["click", findColor(messages, red)],
        ["type_text", {text}],
        (messages) => ["click", findColor(messages, blue)],
        "The form is **sent**."
    ]);
    assert.equal((await active()).title, `Sent: ${text}`);

    const log = await inPage("/", "log");
    assert(log.every((event) => event.trusted), "events look synthetic to the page");
    const press = log.findIndex((event) => event.type === "mousedown");
    const moves = log.slice(0, press).filter((event) => event.type === "mousemove");
    assert(moves.length >= 8, `only ${moves.length} mouse moves before the click`);
    const jumps = moves.slice(1).map((move, index) => Math.hypot(move.x - moves[index].x, move.y - moves[index].y));
    const distance = Math.hypot(moves.at(-1).x - moves[0].x, moves.at(-1).y - moves[0].y);
    assert(Math.max(...jumps) < distance * 0.4, "the mouse jumped");
    assert(Math.abs(log[press].x - 287) <= 3 && Math.abs(log[press].y - 181) <= 3, `clicked at ${log[press].x},${log[press].y}`);
    const inputs = log.filter((event) => event.type === "input");
    assert.equal(inputs.length, [...new Intl.Segmenter().segment(text)].length);
    const gaps = inputs.slice(1).map((event, index) => event.time - inputs[index].time);
    assert(Math.min(...gaps) > 20 && new Set(gaps.map(Math.round)).size > 5, "typing is too regular");
    console.log(`      ${moves.length} mouse moves, ${inputs.length} characters, ${Math.round(gaps.reduce((a, b) => a + b) / gaps.length)} ms apart, screenshot ${seen[0].width}x${seen[0].height}`);

    const sent = JSON.stringify(requests);
    assert(!/<input|<button|id=name/.test(sent), "page code was sent to the model");
});

await test("types with slips that it notices and corrects, and ends with the exact text", async () => {
    const text = "Please send the quarterly report to everyone on the planning team before Friday afternoon, thanks.";
    await open("/");
    await sidebar.evaluate(() => window.nohands.call("setTypingMistakes", [true]));
    try {
        await ask("Write the note", [["screenshot"], (messages) => ["click", findColor(messages, red)], ["type_text", {text}], "Written."]);
    } finally {
        await sidebar.evaluate(() => window.nohands.call("setTypingMistakes", [false]));
    }

    assert.equal(await inPage("/", "document.getElementById('name').value"), text);
    const keys = (await inPage("/", "log")).filter((event) => event.type === "keydown");
    const deletes = keys.filter((event) => event.key === "Backspace").length;
    assert(deletes >= 1, "nothing was mistyped in a hundred characters");
    // Every slip is a real key press that the page sees, followed by its correction
    assert.equal(keys.filter((event) => event.key.length === 1).length - deletes, text.length);
    console.log(`      ${deletes} of ${text.length} characters were mistyped and corrected`);
});

await test("tells the model when an action changed nothing, and lets it watch a page over time", async () => {
    await open("/");
    await ask("Press a key that does nothing", [["screenshot"], ["press_key", {keys: "Escape"}], ["press_key", {keys: "Escape"}], "Nothing happened."]);
    const sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /looks exactly the same as before/);
    assert.match(sent, /stop repeating it/);

    await ask("Watch", [["watch", {seconds: 1}], (messages) => {
        const pictures = messages.at(-1).content.filter((part) => part.type === "image_url").length;
        return `Saw ${pictures} pictures.`;
    }]);
    assert.equal((await agent()).items.at(-1).text, "Saw 4 pictures.");
});

await test("zooms in on the right place, and clicks correctly on an enlarged page", async () => {
    await open("/");
    const setZoom = (level) => app.evaluate(({webContents}, {url, level}) => {
        webContents.getAllWebContents().find((item) => item.getURL() === url)
            .setZoomLevel(level);
    }, {url: `${origin}/`, level});
    await setZoom(1);
    await wait(300);
    let field;
    await ask("Look closely", [
        ["screenshot"],
        (messages) => {
            field = findColor(messages, red);
            return ["zoom", {left: field.x - 40, top: field.y - 10, right: field.x + 40, bottom: field.y + 10}];
        },
        (messages) => {
            const close = findColor(messages, red);
            assert(close.width > 1200 && Math.abs(close.x - close.width / 2) < 8 && close.share > 0.95, JSON.stringify(close));
            return ["click", field];
        },
        ["type_text", {text: "zoomed"}],
        "Done."
    ]);
    const press = (await inPage("/", "log")).find((event) => event.type === "mousedown");
    await setZoom(0);
    assert.equal(await inPage("/", "document.getElementById('name').value"), "zoomed", `clicked at ${JSON.stringify(press)}, field seen at ${JSON.stringify(field)}`);
});

await test("shows the pointer and progress while working", async () => {
    await ask("Wait a little", [["screenshot"], ["move_mouse", {x: 300, y: 300}], ["wait", {seconds: 2}], "Waited."], {finish: false});
    await until(async () => (await agent()).items.some((item) => item.text === "Wait"), "wait step");
    await wait(500);
    assert((await active()).agentActive);
    await capture("working");
    await until(async () => (await agent()).status === "idle", "finish");
    assert(!(await active()).agentActive);
});

await test("sees and uses dropdown menus", async () => {
    await open("/select");
    await ask("Pick three", [
        ["screenshot"],
        (messages) => ["click", findColor(messages, red)],
        (messages) => ["click", findColor(messages, blue)],
        "Picked."
    ]);
    assert.equal(await inPage("/select", "document.getElementById('pick').value"), "Three");
});

await test("follows a link that opens a new tab, which keeps its opener", async () => {
    await open("/popup");
    await ask("Follow it", [
        ["screenshot"],
        (messages) => ["click", findColor(messages, red)],
        (messages) => ["click", findColor(messages, blue)],
        "Followed."
    ]);
    assert.equal((await active()).title, "Child clicked, opener kept");
    await toolbar.getByLabel(/^Close Child/).click();
    await until(async () => (await browser()).tabs.length === 1, "tab to close");
});

await test("types into a frame from another site", async () => {
    await open("/frame");
    await wait(400);
    await ask("Type in the frame", [
        ["screenshot"], (messages) => ["click", findColor(messages, red)], ["type_text", {text: "inside"}], "Typed."
    ]);
    assert.equal((await active()).title, "Frame: inside");
});

await test("selects text with a shortcut and replaces it", async () => {
    await open("/");
    await ask("Replace", [
        ["screenshot"], (messages) => ["click", findColor(messages, red)], ["type_text", {text: "old"}],
        ["press_key", {keys: "cmd+a"}], ["type_text", {text: "new", press_enter: true}], "Replaced."
    ]);
    assert.equal(await inPage("/", "document.getElementById('name').value"), "new");
});

await test("scrolls to find something further down", async () => {
    await open("/scroll");
    await ask("Find it", [
        ["screenshot"], ["scroll", {x: 400, y: 300, direction: "down", amount: 1.5}],
        (messages) => ["click", findColor(messages, blue)], "Found."
    ]);
    assert.equal((await active()).title, "Found below");
    assert((await inPage("/scroll", "log")).filter((event) => event.type === "wheel").length > 5);
});

await test("reports file pickers instead of getting stuck", async () => {
    await open("/file");
    await ask("Upload", [["screenshot"], (messages) => ["click", findColor(messages, red)], "OK."]);
    assert.match(JSON.stringify(requests.at(-1).messages), /file picker/);
});

await test("asks the user, and waits for approval", async () => {
    await open("/");
    await ask("Buy it", [["request_approval", {action: "Buy a lamp for $20"}], ["ask_user", {question: "Which color?"}], "Bought."], {finish: false});
    await sidebar.getByText("Buy a lamp for $20").waitFor();
    await capture("approval");
    assert.equal((await agent()).status, "waiting");
    await sidebar.getByRole("button", {name: "Don't allow"}).click();
    await sidebar.getByPlaceholder(/Answer/).fill("Green");
    await sidebar.getByRole("button", {name: "Reply"}).click();
    await until(async () => (await agent()).status === "idle", "finish");
    const text = JSON.stringify(requests.at(-1).messages);
    assert.match(text, /didn't allow it/);
    assert.match(text, /replied: Green/);
});

await test("can be made to ask before every action", async () => {
    await sidebar.evaluate(() => window.nohands.call("setApproval", ["every"]));
    await ask("Click", [["screenshot"], (messages) => ["click", findColor(messages, blue)], "OK."], {finish: false});
    await sidebar.getByRole("button", {name: "Don't allow"}).click();
    await until(async () => (await agent()).status === "idle", "finish");
    assert(!(await inPage("/", "log")).some((event) => event.type === "mousedown"));
    await sidebar.evaluate(() => window.nohands.call("setApproval", ["risky"]));
});

await test("stops halfway and can go on afterwards", async () => {
    await ask("Type a lot", [["screenshot"], (messages) => ["click", findColor(messages, red)], ["type_text", {text: "a".repeat(300)}], "No."], {finish: false});
    await until(async () => (await inPage("/", "document.getElementById('name').value")).length > 5, "typing");
    await sidebar.getByRole("button", {name: "Stop"}).click();
    await until(async () => (await agent()).status === "idle", "stop", 3000);
    const {length} = await inPage("/", "document.getElementById('name').value");
    await wait(500);
    assert.equal((await inPage("/", "document.getElementById('name').value")).length, length);
    assert(length < 300);
    await ask("Go on", ["Going on."]);
    const {messages} = requests.at(-1);
    const calls = messages.flatMap((message) => message.tool_calls ?? []).map((call) => call.id);
    const answered = messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    assert.deepEqual(answered, calls);
});

await test("keeps working in its tab while the user looks at another", async () => {
    await open("/");
    await ask("Fill in slowly", [
        ["screenshot"], ["wait", {seconds: 2}], (messages) => ["click", findColor(messages, red)], ["type_text", {text: "background"}], "Done."
    ], {finish: false});
    await until(async () => (await agent()).items.some((item) => item.text === "Wait"), "wait step");
    await toolbar.getByLabel("New tab").click();
    await open("/scroll");
    // The new tab has a chat of its own, which waits for the agent that's working in the other one
    assert.notEqual((await agent()).busyElsewhere, null);
    await until(async () => (await agent()).busyElsewhere == null, "finish", 30_000);
    assert.equal((await active()).title, "Scroll");
    assert.equal(await inPage("/", "document.getElementById('name').value"), "background");
    assert.equal((await inPage("/scroll", "log")).filter((event) => event.type === "mousedown").length, 0);
});

await test("switches and closes tabs without reloading them", async () => {
    await open("/spa");
    await inPage("/spa", "window.mark = 1; document.getElementById('b').click()");
    await until(async () => (await active()).url === `${origin}/spa/two`, "address to follow the page");
    assert((await active()).canGoBack);
    await toolbar.getByLabel("New tab").click();
    await open("/");
    await toolbar.getByRole("tab", {name: "SPA"}).click();
    assert.equal(await inPage("/spa/two", "window.mark"), 1);
    const count = () => app.evaluate(({webContents}) => webContents.getAllWebContents().length);
    const before = await count();
    await toolbar.getByLabel("Close SPA").click();
    await until(async () => await count() === before - 1, "closed page to be destroyed");
});

const callToolbar = (method, ...args) => toolbar.evaluate(([name, values]) => window.nohands.call(name, values), [method, args]);
const newTab = () => callToolbar("newTab");
/** Closes every tab but one, which shows the form */
const startOver = async () => {
    await newTab();
    await open("/");
    const keep = (await browser()).activeTabId;
    for (const tab of (await browser()).tabs) if (tab.id !== keep) await callToolbar("closeTab", tab.id);
    await until(async () => (await browser()).tabs.length === 1, "one tab left");
};

await test("groups tabs, keeps them together, and collapses them", async () => {
    await startOver();
    await newTab();
    await open("/scroll");
    await newTab();
    await open("/select");
    const [form, scroll, select] = (await browser()).tabs;

    // A new group asks for its name, and starts where its first tab is
    await toolbar.getByRole("tab", {name: "Form"}).click();
    await callToolbar("groupTab", form.id);
    await toolbar.getByLabel("Group name").fill("Trip");
    await toolbar.getByLabel("Group name").press("Enter");
    const group = await until(async () => (await browser()).groups.find((item) => item.name === "Trip"), "named group");
    assert.equal((await browser()).editingGroupId, null);

    // A tab that joins moves next to the others
    await callToolbar("groupTab", select.id, group.id);
    assert.deepEqual((await browser()).tabs.map((tab) => [tab.title, tab.groupId === group.id]), [["Form", true], ["Select", true], ["Scroll", false]]);
    await capture("groups");

    // Collapsing hides its tabs and moves on to one that can be seen
    await toolbar.getByRole("button", {name: /^Group Trip, 2 tabs/}).click();
    await until(async () => (await browser()).groups[0].collapsed, "collapsed");
    await until(async () => await toolbar.getByRole("tab").count() === 1, "its tabs to be hidden");
    assert.equal((await active()).title, "Scroll");
    assert.equal(await inPage("/", "document.title"), "Form");
    await toolbar.getByRole("button", {name: /^Group Trip/}).click();
    await until(async () => await toolbar.getByRole("tab").count() === 3, "expanded");

    // Dragging a tab onto another puts it beside that one, in its group
    await callToolbar("moveTab", scroll.id, form.id, "after");
    assert.deepEqual((await browser()).tabs.map((tab) => tab.title), ["Form", "Scroll", "Select"]);
    assert((await browser()).tabs.every((tab) => tab.groupId === group.id));

    // Leaving the group puts a tab after it. The group goes when its last tab does
    await callToolbar("ungroupTab", form.id);
    assert.deepEqual((await browser()).tabs.map((tab) => [tab.title, tab.groupId != null]), [["Scroll", true], ["Select", true], ["Form", false]]);
    await callToolbar("removeGroup", group.id);
    assert.equal((await browser()).groups.length, 0);
});

await test("reopens a closed tab, in the group it was in", async () => {
    await startOver();
    await callToolbar("groupTab", (await active()).id);
    await toolbar.getByLabel("Group name").press("Escape");
    await newTab();
    await open("/scroll");
    const group = (await browser()).groups[0];
    await callToolbar("groupTab", (await active()).id, group.id);
    await callToolbar("closeTab", (await active()).id);
    await until(async () => (await browser()).tabs.length === 1, "closed");
    await callToolbar("reopenClosedTab");
    const reopened = await until(async () => (await browser()).tabs.find((tab) => tab.title === "Scroll"), "reopened");
    assert.equal(reopened.groupId, group.id);
    await callToolbar("removeGroup", group.id);
});

await test("keeps a chat for each tab, and shows the one that belongs to the tab on screen", async () => {
    await startOver();
    await ask("Say hello", ["Hello from the form tab."]);
    assert.equal((await agent()).attachment.kind, "tab");
    assert.equal((await agent()).attachment.name, "Form");
    await newTab();
    await open("/scroll");
    await until(async () => (await agent()).items.length === 0, "an empty chat for the new tab");
    await sidebar.getByText("Tab: Scroll").waitFor();
    await ask("Say hello again", ["Hello from the other tab."]);
    await toolbar.getByRole("tab", {name: "Form"}).click();
    await until(async () => (await agent()).items.at(-1)?.text === "Hello from the form tab.", "the first chat again");

    // A tab that joins a group brings its chat along
    await callToolbar("groupTab", (await active()).id);
    await toolbar.getByLabel("Group name").fill("Work");
    await toolbar.getByLabel("Group name").press("Enter");
    await sidebar.getByText("Group: Work").waitFor();
    assert.equal((await agent()).items.at(-1).text, "Hello from the form tab.");
    await callToolbar("removeGroup", (await browser()).groups[0].id);
    await until(async () => (await agent()).attachment.kind === "tab", "a tab's chat again");
    assert.equal((await agent()).items.at(-1).text, "Hello from the form tab.");
});

await test("shows the agent only the tabs of its chat, and groups the tabs it opens", async () => {
    await startOver();
    await newTab();
    await open("/scroll");
    await toolbar.getByRole("tab", {name: "Form"}).click();
    await ask("Open the child page", [["open_tab", {address: `${origin}/child`}], ["switch_tab", {number: 3}], "Opened."]);

    const sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /1\. Form /);
    assert.match(sent, /2\. Child /);
    assert.doesNotMatch(sent, /\d\. Scroll /, "the model was told about a tab outside its chat");
    assert.match(sent, /no tab with that number/);

    const state = await browser();
    assert.equal(state.groups.length, 1);
    assert.deepEqual(state.tabs.map((tab) => [tab.title, tab.groupId === state.groups[0].id]), [["Form", true], ["Child", true], ["Scroll", false]]);
    assert.equal((await agent()).attachment.kind, "group");
    assert.equal((await agent()).attachment.tabCount, 2);
    await capture("attached-chat");
    assert((await agent()).items.some((item) => item.text === "Open the child page"), "the chat didn't follow its tab into the group");

    // The tab that was left out has its own, empty chat
    await toolbar.getByRole("tab", {name: "Scroll"}).click();
    await until(async () => (await agent()).items.length === 0, "the other tab's chat");
});

await test("lets one agent work at a time, and says where it is", async () => {
    await startOver();
    await ask("Ask me", [["ask_user", {question: "Which one?"}], "Thanks."], {finish: false});
    await until(async () => (await agent()).status === "waiting", "question");
    await newTab();
    await open("/scroll");
    await sidebar.getByText("The agent is working in Form.").waitFor();
    assert.equal((await agent()).status, "idle");
    assert(await sidebar.getByRole("button", {name: "Send"}).isDisabled());
    await sidebar.evaluate(() => window.nohands.call("send", ["Ignored"]));
    assert.equal((await agent()).items.length, 0);
    await sidebar.getByRole("button", {name: "Show it"}).click();
    await until(async () => (await active()).title === "Form", "the working chat's tab");
    await sidebar.getByPlaceholder(/Answer/).fill("That one");
    await sidebar.getByRole("button", {name: "Reply"}).click();
    await until(async () => (await agent()).status === "idle", "finish");
});

await test("ends a chat when its last tab closes", async () => {
    await startOver();
    await ask("Say hello", ["Hello."]);
    const first = (await active()).id;
    await newTab();
    await open("/scroll");
    await callToolbar("closeTab", first);
    await callToolbar("reopenClosedTab");
    await until(async () => (await active()).title === "Form", "the tab back");
    assert.equal((await agent()).items.length, 0);
});

await test("finds text in the page", async () => {
    await startOver();
    await open("/find");
    await app.evaluate(({Menu}) => Menu.getApplicationMenu().getMenuItemById("find")
        .click());
    const input = toolbar.getByLabel("Find in page");
    await input.fill("needle");
    await toolbar.getByText("1 of 3").waitFor();
    await input.press("Enter");
    await toolbar.getByText("2 of 3").waitFor();
    await capture("find");
    await toolbar.getByLabel("Previous match").click();
    await toolbar.getByText("1 of 3").waitFor();
    await input.fill("haystack");
    await toolbar.getByText("Not found").waitFor();
    await input.press("Escape");
    await until(async () => (await browser()).find == null, "the find bar to close");
});

await test("saves downloads in the downloads folder and lists them", async () => {
    await startOver();
    await inPage("/", "location.href = '/file.bin'; void 0");
    const file = await until(async () => (await browser()).downloads.find((item) => item.status === "done"), "download");
    assert.equal(file.name, "report.txt");
    assert.equal(path.dirname(file.path), downloadsFolder);
    assert.equal(fs.statSync(file.path).size, 50_000);
    await toolbar.getByRole("button", {name: /report\.txt/}).waitFor();
    await capture("downloads");

    // A second file with the same name doesn't replace the first
    await inPage("/", "location.href = '/file.bin'; void 0");
    await until(async () => (await browser()).downloads.filter((item) => item.status === "done").length === 2, "second download");
    assert.deepEqual(fs.readdirSync(downloadsFolder).toSorted(), ["report (1).txt", "report.txt"]);
    await toolbar.getByRole("button", {name: "Clear"}).click();
    await until(async () => !(await browser()).downloadsOpen, "the list to close");
    assert.equal((await active()).title, "Form");
});

await test("goes back and forward", async () => {
    await open("/");
    await open("/scroll");
    assert(!(await active()).canGoForward);
    await toolbar.getByLabel("Back", {exact: true}).click();
    await until(async () => (await active()).title === "Form", "back");
    await toolbar.getByLabel("Forward").click();
    await until(async () => (await active()).title === "Scroll", "forward");
});

await test("adds, opens and removes bookmarks", async () => {
    await toolbar.getByLabel("Bookmark this page").click();
    await toolbar.getByRole("button", {name: "Scroll", exact: true}).waitFor();
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, "bookmarks.json"), "utf8"))[0].url, `${origin}/scroll`);
    await capture("bookmarks");
    await open("/");
    await toolbar.getByRole("button", {name: "Scroll", exact: true}).click();
    await until(async () => (await active()).title === "Scroll", "bookmark");
    await toolbar.getByLabel("Remove bookmark", {exact: true}).click();
    await until(async () => (await browser()).bookmarks.length === 0, "removal");
});

await test("replaces the address when typing, also after the page changed it", async () => {
    await toolbar.getByLabel("New tab").click();
    await open("/spa");
    await toolbar.getByLabel("Address").click();
    await inPage("/spa", "history.pushState({}, '', '/spa/later'); void 0");
    await until(async () => (await active()).url.endsWith("/spa/later"), "address to change");
    await wait(100);
    await toolbar.keyboard.type(`${origin}/scroll`);
    await toolbar.keyboard.press("Enter");
    await until(async () => (await active()).title === "Scroll", "typed address to open");
    await toolbar.getByLabel("Close Scroll").last()
        .click();
});

await test("explains pages that don't load", async () => {
    const address = toolbar.getByLabel("Address");
    await address.fill("http://localhost:1/");
    await address.press("Enter");
    await until(async () => (await active()).title === "Page didn't load", "error page");
    await wait(300);
    const text = await app.evaluate(async ({webContents}) => {
        const found = webContents.getAllWebContents().find((item) => item.getURL() === "http://localhost:1/");
        return await found?.executeJavaScript("document.body.innerText");
    });
    assert.match(text ?? "", /This page didn't load/);
    await capture("error-page");
});

await test("doesn't hang on a page dialog", async () => {
    await open("/dialog");
    await ask("Click", [["screenshot"], (messages) => ["click", findColor(messages, red)], "The page has a dialog open."], {finish: false});
    await until(async () => (await agent()).status === "idle", "finish", 40_000);
    await capture("dialog");

    // The agent's connection closes the message when it lets go of the page, and the toolbar notices
    await until(async () => (await active()).dialog == null, "the closed message to go away");

    // A message is answered in the toolbar of its tab, and the page carries on
    await inPage("/dialog", "setTimeout(() => { alert('hello there'); document.title = 'Second alert closed' }, 0); void 0");
    await toolbar.getByText("hello there").waitFor();
    await toolbar.getByRole("alertdialog").getByRole("button", {name: "OK"})
        .click();
    await until(async () => (await active()).title === "Second alert closed", "the page to carry on");

    // Going to another tab closes it, so it can't keep the rest of the app waiting
    await inPage("/dialog", "setTimeout(() => { document.title = 'Left: ' + confirm('Stay?') }, 0); void 0");
    await toolbar.getByText("Stay?").waitFor();
    await newTab();
    await open("/scroll");
    assert.equal(await toolbar.getByRole("alertdialog").count(), 0);
    await until(async () => (await browser()).tabs.some((tab) => tab.title === "Left: false" && tab.dialog == null), "the message to close");

    await open("/select");
    await inPage("/select", "setTimeout(() => { document.title = 'Confirmed: ' + confirm('Sure?') }, 0); void 0");
    await toolbar.getByRole("alertdialog").getByRole("button", {name: "Cancel"})
        .click();
    await until(async () => (await active()).title === "Confirmed: false", "the confirm's answer");
});

const goTo = (name) => sidebar.getByRole("navigation").getByRole("button", {name})
    .click();

await test("finds and downloads a model from Hugging Face, even when the connection drops", async () => {
    await goTo("Models");
    await sidebar.getByText("One thing to install first").waitFor();
    await sidebar.getByRole("searchbox").fill("tiny");
    await sidebar.getByRole("button", {name: /^Tiny-GGUF/}).click();
    await sidebar.getByText(/Tiny-F16/).waitFor();
    await capture("models");
    await sidebar.evaluate(() => window.nohands.call("setHubToken", ["hf_secret"]));
    await sidebar.getByRole("button", {name: "Download Tiny-Q4_K_M"}).click();
    await sidebar.getByText(/connection dropped/).waitFor({timeout: 15_000});
    await capture("download-failed");
    await sidebar.getByRole("button", {name: "Try again"}).click();
    await until(async () => (await agent()).library.installed.length === 1, "download", 30_000);
    assert(storageHeaders.at(-1).range, "it started over");
    assert(storageHeaders.every((headers) => headers.authorization == null), "the token was sent to the storage server");
    // A downloaded model is starred, so it stays at hand
    assert.deepEqual((await agent()).library.starred.map((model) => [model.repo, model.versions.length]), [["tests/Tiny-GGUF", 1]]);
    fs.renameSync(path.join(bin, "hidden"), path.join(bin, "llama-server"));
    await sidebar.getByRole("button", {name: "Check again"}).click();
    await until(async () => (await agent()).settings.providers.downloaded.connected, "engine");
    await capture("models-ready");
});

await test("runs a workflow that keeps personal details on this computer", async () => {
    const {port} = hosted.address();
    const connected = await sidebar.evaluate((baseUrl) => window.nohands.call("connect", ["remote", {baseUrl}]), `http://127.0.0.1:${port}`);
    assert(connected.ok, connected.error);
    await sidebar.evaluate(() => window.nohands.call("selectProvider", ["local"]));

    await goTo("Workflows");
    await capture("workflows");
    await sidebar.getByRole("button", {name: /Remove personal details first/}).click();
    await sidebar.getByText("Stays on this computer").waitFor();
    // The box of a step whose data leaves the computer is marked, and picking it says what is sent where
    const hostedStep = sidebar.locator(".node").filter({hasText: "Do the work"});
    assert(await hostedStep.evaluate((element) => element.classList.contains("away")));
    await hostedStep.click();
    await sidebar.getByText("Sent to your own server: Result of Remove personal details").waitFor();
    await sidebar.getByRole("textbox", {name: "Your text"}).fill("Zoë Quill (zoe@quill.example, 303-555-0142) wants a refund.");
    await capture("workflow-editor");
    // The local model misses the email and phone number on purpose
    plan = ["[NAME_1] (zoe@quill.example, 303-555-0142) wants a refund. Regards, Quill"];
    await sidebar.getByRole("button", {name: "Run"}).click();
    const result = sidebar.getByRole("textbox", {name: "Result to check"});
    await result.waitFor();
    assert.equal(await result.inputValue(), "[NAME_1] ([EMAIL_1], [PHONE_1]) wants a refund. Regards, Quill");
    assert.equal(hostedRequests.length, 0);
    await capture("workflow-review");
    await result.fill("[NAME_1] ([EMAIL_1], [PHONE_1]) wants a refund.");
    await sidebar.getByRole("button", {name: "Continue"}).click();
    await sidebar.getByText("Finished").waitFor();
    await capture("workflow-done");
    assert.equal(hostedRequests.length, 1);
    assert(!/Zoë|Quill|quill\.example|555-0142/.test(hostedRequests[0]), "personal details left the computer");
    await sidebar.getByRole("button", {name: "Close"}).click();
    await sidebar.getByRole("button", {name: "All workflows"}).click();
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, "workflows.json"), "utf8"))[0].steps.length, 2);
});

await test("reads the page with one model and uses the browser with another", async () => {
    await open("/");
    await goTo("Workflows");
    await sidebar.getByRole("button", {name: /Read the page, then act/}).click();
    await sidebar.getByRole("textbox", {name: "Your text"}).fill("Fill in the name");
    let place;
    const start = requests.length;
    plan = [
        (messages) => {
            place = findColor(messages, red);
            return "The name field is red.";
        },
        ["screenshot"],
        () => ["click", place],
        ["type_text", {text: "chained"}],
        "The name is filled in."
    ];
    await sidebar.getByRole("button", {name: "Run"}).click();
    await sidebar.getByText("Finished").waitFor({timeout: 30_000});
    await sidebar.getByText("The name is filled in.").waitFor();
    assert.equal(await inPage("/", "document.getElementById('name').value"), "chained");
    assert.match(JSON.stringify(requests[start + 1].messages), /The name field is red/);
    assert.equal(requests[start].tools, undefined);
    await sidebar.getByRole("button", {name: "Close"}).click();
    await sidebar.getByRole("button", {name: "All workflows"}).click();
});

await test("runs steps side by side, with a downloaded model in one of them", async () => {
    const [model] = (await agent()).library.installed;
    const step = (id, provider, model, inputs) => ({id, name: id, kind: "read", provider, model, instructions: `Do ${id}`, inputs, review: false, mask: false});
    const workflow = {id: "mixed", name: "Mixed", steps: [step("facts", "downloaded", model.id, ["request"]), step("risks", "local", "test-vl", ["request"]), step("both", "remote", "big:cloud", ["facts", "risks"])]};
    plan = ["Risks found"];
    hostedRequests.length = 0;
    assert(await sidebar.evaluate((json) => window.nohands.call("saveWorkflow", [json]), JSON.stringify(workflow)));
    const result = await sidebar.evaluate(() => window.nohands.call("runWorkflow", ["mixed", "Hello"]));
    assert(result.ok, result.error);
    const run = await until(async () => {
        const {workflows} = await agent();
        return workflows.run.status === "running" ? null : workflows.run;
    }, "workflow", 90_000);
    assert.equal(run.status, "done", JSON.stringify(run.steps));
    assert(run.steps[0].text.length > 0);
    console.log(`      downloaded model said: ${JSON.stringify(run.steps[0].text.slice(0, 60))}`);
    assert.match(hostedRequests[0], /Result of “facts”.*Risks found/);
    assert.deepEqual((await agent()).library.loadedModels, [model.id]);
    await sidebar.getByRole("button", {name: "Close"}).click();
});

await test("draws a workflow: boxes for models, arrows between them, and a condition on an arrow", async () => {
    await goTo("Workflows");
    await sidebar.getByRole("button", {name: /^Start empty/}).click();
    const id = await until(async () => (await agent()).workflows.list.find((item) => item.name === "New workflow")?.id, "new workflow");
    const saved = async () => (await agent()).workflows.list.find((item) => item.id === id);
    const center = async (locator) => {
        const box = await locator.boundingBox();
        return {x: box.x + (box.width / 2), y: box.y + (box.height / 2)};
    };
    const dragTo = async (from, to) => {
        const [start, end] = [await center(from), await center(to)];
        await sidebar.mouse.move(start.x, start.y);
        await sidebar.mouse.down();
        await sidebar.mouse.move((start.x + end.x) / 2, (start.y + end.y) / 2, {steps: 5});
        await sidebar.mouse.move(end.x, end.y, {steps: 5});
        await sidebar.mouse.up();
    };

    // The sidebar makes room for the drawing
    const wide = await until(async () => {
        const width = await sidebar.evaluate(() => innerWidth);
        return width > 600 ? width : null;
    }, "a wider sidebar");
    await sidebar.getByLabel("Name", {exact: true}).fill("Sort");
    await sidebar.getByRole("button", {name: "Add step"}).click();
    await sidebar.getByLabel("Name", {exact: true}).fill("Refund");
    await sidebar.getByRole("button", {name: "Add step"}).click();
    await sidebar.getByLabel("Name", {exact: true}).fill("Thanks");
    const node = (name) => sidebar.locator(".node").filter({hasText: name});

    // An arrow is drawn from the dot under a box to another box
    await dragTo(sidebar.getByLabel("Draw an arrow from Sort"), node("Refund"));
    await dragTo(sidebar.getByLabel("Draw an arrow from Sort"), node("Thanks"));
    await until(async () => {
        const {steps} = await saved();
        return steps.filter((step) => step.inputs.includes(steps[0].id)).length === 2;
    }, "two arrows");
    await capture("workflow-canvas");

    // The condition is written on the arrow
    await sidebar.getByRole("button", {name: "Arrow from Sort to Refund: always"}).click();
    await sidebar.getByLabel("Follow this arrow when").fill("The customer asks for money back");
    await sidebar.getByRole("button", {name: "Arrow from Sort to Thanks: always"}).click();
    await sidebar.getByLabel("Follow this arrow when").fill("The customer is happy");
    await sidebar.getByRole("button", {name: "Arrow from Sort to Refund: The customer asks for money back"}).waitFor();
    await until(async () => Object.values((await saved()).steps[1].conditions)[0] === "The customer asks for money back", "saved condition");

    // An arrow can't close a circle, and a box can be moved
    await dragTo(sidebar.getByLabel("Draw an arrow from Refund"), node("Sort"));
    await sidebar.getByText(/would make a circle/).waitFor();
    const before = await node("Thanks").boundingBox();
    const grab = await center(node("Thanks"));
    await sidebar.mouse.move(grab.x, grab.y);
    await sidebar.mouse.down();
    await sidebar.mouse.move(grab.x + 60, grab.y + 30, {steps: 6});
    await sidebar.mouse.up();
    const after = await node("Thanks").boundingBox();
    assert(Math.abs(after.x - before.x - 60) < 6 && Math.abs(after.y - before.y - 30) < 6, `moved from ${before.x},${before.y} to ${after.x},${after.y}`);
    await until(async () => (await saved()).steps[2].position != null, "saved position");

    // Running it follows only the arrow whose condition fits, and the drawing shows which way it went
    await sidebar.getByLabel("All workflows").click();
    // The editor saves once more as it closes
    await wait(700);
    const steps = (await saved()).steps;
    await sidebar.evaluate((json) => window.nohands.call("saveWorkflow", [json]), JSON.stringify({...(await saved()), steps: steps.map((step, index) => (
        {...step, provider: "local", model: "test-vl", instructions: ["Say what the customer wants.", "Write the refund note.", "Write a thank-you."][index], inputs: index === 0 ? ["request"] : step.inputs}
    ))}));
    // The list on screen has to catch up with what was just saved behind its back
    await wait(400);
    await sidebar.getByRole("button", {name: /^New workflow/}).click();
    plan = ["The customer wants a refund.", "1: yes\n2: no", "Refund approved."];
    await sidebar.getByRole("textbox", {name: "Your text"}).fill("I want my money back");
    await sidebar.getByRole("button", {name: "Run", exact: true}).click();
    await sidebar.getByText("Finished").waitFor({timeout: 30_000});
    const {run} = (await agent()).workflows;
    assert.deepEqual(run.steps.map((step) => step.status), ["done", "done", "skipped"]);
    assert.deepEqual(run.steps[0].followed, [steps[1].id]);
    assert.match(JSON.stringify(requests.at(-2).messages), /1\. The customer asks for money back\\n2\. The customer is happy/);
    assert(await node("Thanks").evaluate((element) => element.classList.contains("skipped")));
    await capture("workflow-run-canvas");
    await sidebar.getByRole("button", {name: "Close"}).click();
    await sidebar.getByLabel("All workflows").click();
    await until(async () => await sidebar.evaluate(() => innerWidth) < wide, "the sidebar to go back");
    await sidebar.evaluate((workflowId) => window.nohands.call("removeWorkflow", [workflowId]), id);
});

await test("teaches the model with a skill, a document and corrected answers", async () => {
    await sidebar.evaluate(() => window.nohands.call("selectProvider", ["local"]));
    await startOver();
    await goTo("Teach");

    // A skill, which the agent uses
    await sidebar.getByRole("button", {name: "New skill"}).click();
    await sidebar.getByLabel("Skill name").fill("Our tone");
    await sidebar.getByLabel("When it applies").fill("Replies to customers");
    await sidebar.getByLabel("What the model should do").fill("Sign off with: Warmly, the kettle team.");
    await sidebar.getByLabel("The agent in the chat uses this skill").check();
    await sidebar.getByRole("button", {name: "Save skill"}).click();
    await sidebar.getByText("Replies to customers, used by the agent").waitFor();

    // A document, picked with the system's file dialog, to look things up in
    const handbook = path.join(profile, "handbook.txt");
    // Long enough to be several passages, so that only the fitting one is looked up
    const filler = " Ask the shop when in doubt, and keep the receipt with the box.".repeat(6);
    fs.writeFileSync(handbook, `Refunds\n\nA kettle may be returned within 30 days. The refund arrives within five working days.${filler}\n\n` +
        `Warranty\n\nEvery kettle has a two year warranty, which doesn't cover limescale.${filler}`);
    await app.evaluate(({dialog}, file) => {
        dialog.showOpenDialog = async () => ({canceled: false, filePaths: [file]});
    }, handbook);
    await sidebar.getByRole("button", {name: "Add a text file"}).click();
    await sidebar.getByText("handbook.txt").waitFor();
    await sidebar.getByLabel("The agent in the chat looks things up in these").click();
    await until(async () => (await agent()).teach.agentLookup, "lookup on");
    await capture("teach");

    // The chat's model gets the skill and the passage that fits. The chat itself shows only what was typed
    await goTo("Agent");
    await ask("How long does a refund take?", ["About a week."]);
    let sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /Warmly, the kettle team/);
    assert.match(sent, /refund arrives within five working days/);
    assert.doesNotMatch(sent, /two year warranty/, "a passage that doesn't fit was sent along");
    assert.equal((await agent()).items.find((item) => item.type === "user").text, "How long does a refund take?");

    // A corrected answer is kept, and shown to the model when something similar is asked
    await sidebar.getByRole("button", {name: "Correct it"}).click();
    await sidebar.getByLabel("The answer as it should be").fill("A refund takes five working days.");
    await sidebar.getByRole("button", {name: "Save correction"}).click();
    await sidebar.getByText("Saved your correction.").waitFor();
    assert.deepEqual((await agent()).teach.examples.map((example) => [example.label, example.answer, example.corrected]),
        [["Chat", "A refund takes five working days.", true]]);
    await ask("How long will my refund take?", ["Five working days."]);
    sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /Answers the user approved before.*A refund takes five working days\./);
    await sidebar.getByRole("button", {name: "Good answer"}).click();
    await sidebar.getByText("Saved as a good answer.").waitFor();

    // A workflow step is given the skill and the lookup by ticking them
    await goTo("Workflows");
    await sidebar.getByRole("button", {name: /^Start empty/}).click();
    await sidebar.getByLabel("Instructions").fill("Reply to the customer.");
    await sidebar.getByLabel("Skill: Our tone").check();
    await sidebar.getByLabel("Look things up in my documents").check();
    plan = ["You can return it within 30 days."];
    await sidebar.getByRole("textbox", {name: "Your text"}).fill("Can I return my kettle? What about the warranty and limescale?");
    await sidebar.getByRole("button", {name: "Run", exact: true}).click();
    await sidebar.getByText("Finished").waitFor({timeout: 30_000});
    sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /Warmly, the kettle team/);
    assert.match(sent, /From the user's documents.*two year warranty/);
    await sidebar.getByRole("button", {name: "Good answer"}).click();
    await until(async () => (await agent()).teach.examples.length === 3, "the step's example");
    await sidebar.getByRole("button", {name: "Close"}).click();
    const {id} = (await agent()).workflows.list.find((item) => item.name === "New workflow");
    await sidebar.getByLabel("All workflows").click();
    await wait(600);
    await sidebar.evaluate((workflowId) => window.nohands.call("removeWorkflow", [workflowId]), id);

    // What was taught is listed, and can be taken away again
    await goTo("Teach");
    await sidebar.getByText("New workflow: Step 1").waitFor();
    await capture("teach-examples");
    for (const example of (await agent()).teach.examples) await sidebar.evaluate((exampleId) => window.nohands.call("removeExample", [exampleId]), example.id);
    await sidebar.getByRole("button", {name: "Delete Our tone"}).click();
    await sidebar.getByRole("button", {name: "Remove handbook.txt"}).click();
    await until(async () => {
        const {teach} = await agent();
        return teach.skills.length + teach.documents.length + teach.examples.length === 0;
    }, "everything removed");
    await goTo("Agent");
});

await test("trains an add-on from saved examples, and offers the trained model to steps", async () => {
    await sidebar.evaluate(() => window.nohands.call("selectProvider", ["local"]));
    await startOver();
    await goTo("Agent");
    for (let count = 1; count <= 9; count++) {
        await ask(`Question ${count}`, [`Answer ${count}`]);
        await sidebar.evaluate((answer) => window.nohands.call("saveChatExample", [answer]), `Better answer ${count}`);
    }
    assert.equal((await agent()).teach.examples.length, 9);

    // The tools are installed once, then one button trains
    await goTo("Teach");
    assert.equal(await sidebar.getByRole("button", {name: "Improve this model"}).count(), 0);
    await sidebar.getByRole("button", {name: "Set up training"}).click();
    await sidebar.getByRole("button", {name: "Improve this model"}).waitFor({timeout: 20_000});
    await sidebar.getByLabel("Model to train, in the form MLX reads").fill("mlx-community/Tiny-8bit");
    await sidebar.getByLabel("Model to train, in the form MLX reads").blur();
    await until(async () => (await agent()).teach.training.baseModel === "mlx-community/Tiny-8bit", "the model to train");
    await sidebar.getByRole("button", {name: "Improve this model"}).click();
    const addOn = await until(async () => {
        const {training} = (await agent()).teach;
        return training.status === "idle" ? training.addOns[0] : null;
    }, "training", 30_000);
    assert.equal(addOn.examples, 7);
    assert.equal(addOn.comparisons.length, 2);
    assert.match(addOn.comparisons[0].before, /^before /);
    assert.match(addOn.comparisons[0].after, /^after \(weights at /);
    await sidebar.getByText("Before and after, on questions it didn't learn from").click();
    await capture("training");

    // The trained model is one of the models a step can use, and answers through its add-on
    await until(async () => (await agent()).settings.providers.trained.models.includes(addOn.id), "the trained model to be offered");
    const step = {id: "a", name: "a", kind: "read", provider: "trained", model: addOn.id, instructions: "Reply", inputs: ["request"], review: false, mask: false};
    await sidebar.evaluate((json) => window.nohands.call("saveWorkflow", [json]), JSON.stringify({id: "taught", name: "Taught", steps: [step]}));
    const result = await sidebar.evaluate(() => window.nohands.call("runWorkflow", ["taught", "Hello there"]));
    assert(result.ok, result.error);
    const run = await until(async () => {
        const {workflows} = await agent();
        return workflows.run.status === "running" ? null : workflows.run;
    }, "workflow", 60_000);
    assert.equal(run.status, "done", JSON.stringify(run.steps));
    assert.match(run.steps[0].text, /^after \(weights at \d+\) \[mlx-community\/Tiny-8bit\]/);
    await sidebar.evaluate(() => window.nohands.call("closeRun", []));

    // Switched off, it isn't offered. Deleting it leaves nothing running
    await sidebar.getByLabel("Offer it as a model, under “Trained by you”").click();
    await until(async () => !(await agent()).settings.providers.trained.connected, "the trained model to go");
    await sidebar.getByRole("button", {name: `Delete ${addOn.id}`}).click();
    await until(async () => (await agent()).teach.training.addOns.length === 0, "the add-on to be deleted");
    await sidebar.evaluate(() => window.nohands.call("removeWorkflow", ["taught"]));
    for (const example of (await agent()).teach.examples) await sidebar.evaluate((id) => window.nohands.call("removeExample", [id]), example.id);
    await goTo("Agent");
});

await test("keeps the last edit when leaving, and doesn't bring back a deleted workflow", async () => {
    await goTo("Workflows");
    await sidebar.getByRole("button", {name: /^Mixed/}).click();
    const name = sidebar.getByRole("textbox", {name: "Workflow name"});
    await name.fill("Renamed");
    await goTo("Models");
    await wait(600);
    assert((await agent()).workflows.list.some((item) => item.name === "Renamed"), "the edit was lost");

    await goTo("Workflows");
    await sidebar.getByRole("button", {name: /^Renamed/}).click();
    sidebar.once("dialog", (dialog) => void dialog.accept());
    await name.fill("Gone");
    await sidebar.getByRole("button", {name: "Delete workflow"}).click();
    await wait(800);
    assert(!(await agent()).workflows.list.some((item) => item.id === "mixed"), "the workflow came back");
});

await test("deletes a downloaded model and unloads it", async () => {
    await goTo("Models");
    await capture("models-loaded");
    const [model] = (await agent()).library.installed;
    await sidebar.evaluate((id) => window.nohands.call("removeModel", [id]), model.id);
    const {library, settings} = await agent();
    assert.deepEqual([library.installed.length, library.loadedModels.length, settings.providers.downloaded.connected], [0, 0, false]);
    await goTo("Agent");
});

await test("keeps a deleted model starred, and downloads it again from there", async () => {
    await goTo("Models");
    assert.deepEqual((await agent()).library.starred.map((model) => model.repo), ["tests/Tiny-GGUF"]);
    await sidebar.getByText("deleted from this computer").waitFor();
    await sidebar.getByRole("button", {name: "Download Tiny-Q4_K_M again"}).click();
    await until(async () => (await agent()).library.installed.length === 1, "download", 30_000);
    await sidebar.getByText("On this computer", {exact: true}).first()
        .waitFor();

    // Stars are set and removed from the search results, without downloading anything
    await sidebar.getByRole("searchbox").fill("tiny-vl");
    await sidebar.getByRole("button", {name: "Star Tiny-VL-GGUF"}).click();
    await until(async () => (await agent()).library.starred.length === 2, "star");
    await sidebar.getByText("Not downloaded yet").waitFor();
    await capture("starred");
    await sidebar.getByRole("button", {name: "Remove star from Tiny-VL-GGUF"}).first()
        .click();
    await until(async () => (await agent()).library.starred.length === 1, "star removed");
    assert.equal((await agent()).library.installed.length, 1);
    await goTo("Agent");
});

await test("keeps two downloaded models in memory, and gives each step its own settings", async () => {
    await sidebar.evaluate(() => window.nohands.call("downloadModel", ["tests/Tiny-VL-GGUF/Tiny-Q4_K_M.gguf"]));
    const models = await until(async () => {
        const {installed} = (await agent()).library;
        return installed.length === 2 ? installed : null;
    }, "second model", 30_000);
    const step = (id, provider, model, options) => (
        {id, name: id, kind: "read", provider, model, instructions: `Do ${id}`, inputs: ["request"], review: false, mask: false, options}
    );
    const workflow = {id: "pair", name: "Pair", steps: [
        step("one", "downloaded", models[0].id, {}), step("two", "downloaded", models[1].id, {}),
        // An effort is left out for a model that doesn't take one
        step("three", "local", "test-vl", {temperature: 0.3, maxTokens: 50, effort: "high"})
    ]};
    plan = ["Third"];
    await goTo("Workflows");
    assert(await sidebar.evaluate((json) => window.nohands.call("saveWorkflow", [json]), JSON.stringify(workflow)));
    const result = await sidebar.evaluate(() => window.nohands.call("runWorkflow", ["pair", "Hello"]));
    assert(result.ok, result.error);
    const run = await until(async () => {
        const {workflows} = await agent();
        return workflows.run.status === "running" ? null : workflows.run;
    }, "workflow", 90_000);
    assert.equal(run.status, "done", JSON.stringify(run.steps));
    assert.deepEqual((await agent()).library.loadedModels.toSorted(), models.map((model) => model.id).toSorted());
    assert.deepEqual([requests.at(-1).temperature, requests.at(-1).max_tokens, requests.at(-1).reasoning], [0.3, 50, undefined]);
    await sidebar.getByRole("button", {name: "Close"}).click();

    // The step's settings can be changed in the editor, and only the ones its model takes are offered
    await sidebar.getByRole("button", {name: /^Pair/}).click();
    await sidebar.getByRole("button", {name: /^three/}).click();
    assert.equal(await sidebar.getByLabel("Longest answer, in tokens").inputValue(), "50");
    assert.equal(await sidebar.getByLabel("How hard it thinks").count(), 0);
    await capture("step-settings");
    await sidebar.getByLabel(/^Temperature/).fill("1.5");
    await sidebar.getByLabel("All workflows").click();
    await until(async () => (await agent()).workflows.list.find((item) => item.id === "pair").steps[2].options.temperature === 1.5, "saved setting");
    await goTo("Agent");
});

await test("gives websites no access to the app", async () => {
    await open("/hostile");
    const found = await until(async () => {
        const value = await inPage("/hostile", "found");
        return value;
    }, "page");
    assert.deepEqual([found.ipc, found.node, found.process], ["undefined", "undefined", "undefined"]);
    await assert.rejects(sidebar.evaluate(() => window.nohands.call("navigate", ["https://example.com"])), /Not allowed/);
    await assert.rejects(toolbar.evaluate(() => window.nohands.call("constructor", [])), /Not allowed/);
    await sidebar.evaluate(() => {
        location.href = "https://example.com/";
    });
    await wait(300);
    assert.match(sidebar.url(), /sidebar\.html$/);
    const tabs = (await browser()).tabs.length;
    await inPage("/hostile", "window.open('file:///etc/passwd'); window.open('smb://x/y'); void 0");
    await wait(300);
    assert.equal((await browser()).tabs.length, tabs);
    const address = toolbar.getByLabel("Address");
    await address.fill("file:///etc/passwd");
    await address.press("Enter");
    await until(async () => (await active()).url.startsWith("https://www.google.com/search"), "search instead of a file");
});

if (uiErrors.length > 0) console.log("UI console errors:", uiErrors);
if (process.env.E2E_LOG) console.log(appLog.join(""));
await test("keeps cookies while the app is open", async () => {
    await startOver();
    await open("/cookie");
    assert.equal((await active()).title, "Cookie: new");
    await toolbar.getByLabel("Reload").click();
    await until(async () => (await active()).title === "Cookie: returned", "the cookie to come back");
    await callToolbar("groupTab", (await active()).id);
    await toolbar.getByLabel("Group name").fill("Kept");
    await toolbar.getByLabel("Group name").press("Enter");
    await until(async () => (await browser()).groups[0]?.name === "Kept", "group");
    // Long enough for the open tabs to be written down
    await wait(600);
});

await test("quitting stops the model that's loaded", async () => {
    await sidebar.evaluate(() => window.nohands.call("downloadModel", ["tests/Tiny-GGUF/Tiny-Q4_K_M.gguf"]));
    const model = await until(async () => (await agent()).library.installed[0], "download", 30_000);
    const step = {id: "a", name: "a", kind: "read", provider: "downloaded", model: model.id, instructions: "Hi", inputs: ["request"], review: false, mask: false};
    await sidebar.evaluate((json) => window.nohands.call("saveWorkflow", [json]), JSON.stringify({id: "last", name: "Last", steps: [step]}));
    await sidebar.evaluate(() => window.nohands.call("runWorkflow", ["last", "Hello"]));
    await until(async () => (await agent()).workflows.run?.status !== "running", "workflow", 60_000);
    const isRunning = () => {
        try {
            return execFileSync("pgrep", ["-f", path.join(profile, "models")]).toString()
                .trim() !== "";
        } catch {
            return false;
        }
    };
    assert(isRunning(), "the model isn't loaded");
    await app.evaluate((electronModule) => {
        setTimeout(() => electronModule.app.quit(), 50);
    });
    await until(() => appProcess.exitCode != null || appProcess.signalCode != null, "the app to quit");
    assert(!isRunning(), "llama.cpp was left running");
});

await test("brings back tabs, groups, cookies and cached files after a restart", async () => {
    await until(() => appProcess.exitCode != null || appProcess.signalCode != null, "the app to quit");
    const hits = cachedHits;
    const second = await electron.launch(launchOptions);
    const secondProcess = second.process();
    try {
        const bar = await until(() => second.context().pages()
            .find((item) => item.url().endsWith("/dist/index.html")), "toolbar");
        const state = await until(async () => {
            const current = await bar.evaluate(() => window.nohands.call("getState", []));
            return current.tabs.some((tab) => tab.title.startsWith("Cookie:") && !tab.isLoading) ? current : null;
        }, "the tab to come back", 20_000);
        const tab = state.tabs.find((item) => item.title.startsWith("Cookie:"));
        assert.equal(tab.title, "Cookie: returned", "the cookie was lost");
        assert.equal(state.groups.find((group) => group.id === tab.groupId)?.name, "Kept");
        assert.equal(state.tabs.length, 1);
        assert.equal(cachedHits, hits, "the cached file was fetched again");
    } finally {
        await Promise.race([second.close().catch(() => undefined), wait(3000)]);
        secondProcess.kill("SIGKILL");
    }
});

await Promise.race([app.close().catch(() => undefined), wait(3000)]);

appProcess.kill("SIGKILL");
hosted.close();
hub.close();
storage.close();
site.close();
model.close();
fs.rmSync(profile, {recursive: true, force: true});
const failed = results.filter(([ok]) => !ok).length;
console.log(`${results.length - failed} of ${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
