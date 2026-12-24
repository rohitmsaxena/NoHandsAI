# NoHandsAI

A desktop browser with an AI agent in the sidebar. The agent looks at screenshots of the page, moves a mouse and types on a keyboard, as a person would. It doesn't read the page's code.

## Start

You need Node.js 22.12 or later.

```bash
npm install
npm start
```

## Connect a model

Open the sidebar's settings and pick one:

| Option | What you need |
| --- | --- |
| Anthropic | An API key from the Claude Console |
| OpenAI | An API key from the OpenAI platform |
| On this computer | Ollama, LM Studio or llama.cpp's server, with a model that can see images |
| Your own server | The address of any server with an OpenAI-style API, and a key if it needs one |

For Ollama, run `ollama pull qwen3-vl`, then connect to `http://localhost:11434`. Qwen3-VL gives positions on a grid from 0 to 1000, so change "Positions the model gives" in settings after connecting. If clicks land in the wrong place with another model, try the same setting.

Small models that can't call tools are asked to write their actions as text instead, which is less reliable.

## Browser

Tabs, address bar with search, back, forward, reload, bookmarks and zoom.

| Action | Shortcut (Ctrl on Windows and Linux) |
| --- | --- |
| New tab, close tab | Cmd+T, Cmd+W |
| Address bar | Cmd+L |
| Bookmark | Cmd+D |
| Next or previous tab | Ctrl+Tab, Ctrl+Shift+Tab |
| Show or hide the agent | Cmd+Shift+A |

## How the agent works

1. It takes a picture of the tab (`electron/agent/page.ts`) and sends it to the model.
2. The model picks an action, such as a click at a position (`electron/agent/tools.ts`).
3. The mouse moves there along a curve, or the text is typed one character at a time with uneven pauses (`electron/agent/human.ts`).
4. It takes a new picture and repeats, up to 80 steps.

The mouse is the agent's own pointer, drawn over the page. Your real pointer stays free, and you can use other tabs while it works.

While the agent is in a tab, dropdown menus open inside the page. They're normally drawn by the system, which screenshots of the page don't include.

## Safety

- Websites can contain text that tries to give the agent orders. It's told to ignore that and to ask before risky steps, but models make mistakes. Watch it on accounts that matter, or turn on "Before every action".
- Screenshots go to the model you connect. Only a model on your own computer or server keeps them there.
- The agent is told not to type passwords, codes or card numbers. It asks you to do that in the page.
- API keys are encrypted with the system keychain and never reach the sidebar or any website.
- Each website is asked about before it can use the camera, microphone, location, notifications or clipboard.

## Develop

```bash
npm test          # unit tests
npm run test:e2e  # runs the real app against test pages and a stand-in model (needs ImageMagick; use xvfb-run without a display)
npm run lint
npm run build     # installers, in release/
```

| Folder | Contents |
| --- | --- |
| `electron/browser` | Tabs, addresses, bookmarks, permissions |
| `electron/agent` | The agent, its mouse and keyboard, and the model providers |
| `electron/window.ts` | The window, its layout, and what each view may do |
| `src` | The toolbar and sidebar (React) |
| `shared` | Types used by both sides |
