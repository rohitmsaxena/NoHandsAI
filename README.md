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
| Downloaded models | Get them from Hugging Face under Models. Needs llama.cpp (`brew install llama.cpp`) |
| On this computer | Ollama, LM Studio or llama.cpp's server, with a model that can see images |
| Your own server | The address of any server with an OpenAI-style API, and a key if it needs one |

The agent needs a model that can see images. Qwen3-VL is a good one to start with.

If clicks land in the wrong place, change "Positions the model gives" in settings. Automatic uses a 0 to 1000 grid for Qwen3-VL and later, and pixels for everything else.

Small models that can't call tools are asked to write their actions as text instead, which is less reliable.

## Models from Hugging Face

Search under Models in the sidebar and pick a version. Only GGUF models are shown, because those run in llama.cpp. For models that can see, the extra file for reading images comes along automatically.

Downloads continue where they stopped after an interruption, and are checked against Hugging Face's checksum. Models that ask you to accept terms need an access token. Only one downloaded model is in memory at a time, and it's unloaded after 10 minutes without use.

## Workflows

A workflow is a chain of steps, each with its own model. For example:

- A model on your computer removes personal details, then Anthropic does the hard part.
- Two models look for different things in the same text, and a third combines the results.
- One model reads the open page, and another uses the browser with what it found.

For each step you choose what it gets: your text, a picture of the open page, or the result of any earlier step. **A step's model is sent only what you picked**, plus the screenshots and tab names it needs if it uses the browser. The line under each step says where its data goes. Steps that don't depend on each other run at the same time.

A step can also wait for you to check and edit its result, and mask emails, phone numbers, card numbers and similar without relying on a model. No model finds every personal detail, so keep the check on for anything sensitive.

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
- Screenshots go to the model you connect. Only a model on your own computer or server keeps them there. Ollama models with "cloud" in the name are hosted.
- The agent is told not to type passwords, codes or card numbers. It asks you to do that in the page.
- API keys are encrypted with the system keychain and never reach the sidebar or any website.
- Mac builds without a signing certificate store cookies unencrypted, because macOS would otherwise block every new build with a keychain prompt. Set `CSC_NAME` or `CSC_LINK` to build a signed app with encrypted cookies.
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
| `electron/models` | Hugging Face search, downloads, and running downloaded models |
| `electron/workflows` | Running workflows |
| `electron/window.ts` | The window, its layout, and what each view may do |
| `src` | The toolbar and sidebar (React) |
| `shared` | Types used by both sides |
