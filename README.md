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

Results can be ordered by downloads, likes, trending or newest. Star a model to keep it at hand. A model you download is starred too, so after you delete its files it stays under Starred, where one click downloads the same version again.

Downloads continue where they stopped after an interruption, and are checked against Hugging Face's checksum. Models that ask you to accept terms need an access token.

Several downloaded models stay in memory at once when they fit in 70% of the computer's memory. When the next one doesn't fit, the ones that went unused longest are unloaded first, and a model that's busy is waited for. A model is unloaded after 10 minutes without use.

## Workflows

A workflow is a drawing of steps, each with its own model. Every step is a box, and an arrow gives a step the result of the one before it. Drag a box to move it, and drag from the dot under a box to another box to draw an arrow.

An arrow can carry a condition, in your own words, such as "the customer asks for a refund". When a step is done, its own model checks its result against the conditions on its arrows, and only the arrows that fit are followed. A step that no arrow leads to is left out. An arrow without a condition is always followed. Arrows only go forward, so a workflow can fork and join but not loop.

During a run the drawing shows how far each step is, and which arrows were followed. For example:

- A model on your computer removes personal details, then Anthropic does the hard part.
- Two models look for different things in the same text, and a third combines the results.
- One model reads the open page, and another uses the browser with what it found.

Each step has its model's settings: how hard it thinks, how long the answer may be, and its temperature. Only the settings a model takes are offered. A step can also add an Anthropic or OpenAI key, which is checked before it's saved.

For each step you choose what it gets: your text, a picture of the open page, or the result of any earlier step. **A step's model is sent only what you picked**, plus the screenshots and tab names it needs if it uses the browser. The line under each step says where its data goes. Steps that don't depend on each other run at the same time.

A step can also wait for you to check and edit its result, and mask emails, phone numbers, card numbers and similar without relying on a model. No model finds every personal detail, so keep the check on for anything sensitive.

## Teach your model

The Teach tab is for making the model you already use better at your work. It works the same with every model, downloaded or hosted, and doesn't change the model itself.

- **Skills** are know-how you write once, such as your tone or the steps of a task. Tick a skill on a workflow step, or let the agent in the chat use it. Its text is added to what the model is told.
- **Documents** are text files the model can look things up in. For each question, the few passages that fit are found by the words they share, and only those are given to the model. No model is needed to find them.
- **Examples** are answers you marked as good or corrected, with "Good answer" and "Correct it" under an answer in the chat or in a workflow result. When the model does the same job again, it's shown the closest ones, so it copies their form and style. They can be saved as a JSONL file for training tools.

- **Training** makes a small add-on (LoRA) for a model from your examples, so the model itself answers your way without being shown the examples each time. It needs a Mac with Apple silicon and at least 8 saved examples. "Set up training" installs Apple's MLX tools once, about 1 GB, into a Python environment of the app's own. "Improve this model" then trains, usually in under a minute for a small model.
  - The model is trained in the form MLX reads, which is a separate download from the GGUF file that llama.cpp runs. The app suggests the matching one from the MLX community on Hugging Face.
  - Some examples are held back. Training stops at the point where the held-back answers were predicted best, and you see how the model answered those questions before and after.
  - The add-on shows up as a model under "Trained by you". The original model is untouched, and the add-on can be switched off or deleted.
  - A trained model is good at the job it learned. It's a poor choice for the browsing agent, because a small model that learned one style tends to use it everywhere.

Everything you teach is kept in files on this computer. A step's model gets a skill, passages or examples only when you turned them on for that step.

## Browser

Tabs, address bar with search, back, forward, reload, bookmarks, zoom, find in page, downloads and a right-click menu. Open tabs and groups come back after a restart.

Right-click a tab to put it in a group. A group has a name and a color, keeps its tabs together, and hides them when you click its name. Drag a tab onto another to move it there, and into that tab's group. A link opened from a grouped tab joins the group.

Downloads go to your Downloads folder and are listed under the toolbar. A page's alert or confirm message shows in the toolbar of its own tab, so one page can't hold up the others.

| Action | Shortcut (Ctrl on Windows and Linux) |
| --- | --- |
| New tab, close tab | Cmd+T, Cmd+W |
| Reopen the last closed tab | Cmd+Shift+T |
| Go to a tab by its place | Cmd+1 to Cmd+9 |
| Find in page | Cmd+F |
| Clear browsing data | Cmd+Shift+Backspace |
| Address bar | Cmd+L |
| Bookmark | Cmd+D |
| Next or previous tab | Ctrl+Tab, Ctrl+Shift+Tab |
| Show or hide the agent | Cmd+Shift+A |

## Chats belong to tabs

Every chat is attached to one tab, or to one group of tabs. The sidebar shows the chat of the tab you're looking at, and says what it's attached to. The agent is only told about the tabs of its chat, and can't switch to or close any others.

A tab that the agent opens is grouped with the tab it came from, so everything a task opens stays together. One agent works at a time. A chat ends when its last tab is closed, and chats aren't kept between launches.

## How the agent works

1. It takes a picture of the tab (`electron/agent/page.ts`) and sends it to the model.
2. The model picks an action, such as a click at a position (`electron/agent/tools.ts`).
3. The browser carries the action out the way a person would (`electron/agent/human.ts`). The model only says what to do, such as "type this text". How it's done is the browser's part:
   - The mouse moves along a curve, and on a long reach sometimes lands a little past its target and settles back.
   - Text is typed one character at a time with uneven pauses. Now and then a neighboring key is hit, two letters are swapped, or a letter or space is left out. It's noticed, deleted back to where it went wrong and typed again, so the page always ends up with the exact text.
   - A long scroll sometimes goes a little too far and comes back.
   - Slips never happen in password, code and card fields, and can be turned off in settings.
4. It takes a new picture and repeats, up to 80 steps. The model is told when an action left the page as it was, so it tries another way instead of repeating itself. For things that move, such as a video, it can watch the page and get a few pictures over some seconds.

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
E2E_ONLY="groups|chat" npm run test:e2e  # only the tests whose names match
npm run lint
npm run build     # installers, in release/
```

| Folder | Contents |
| --- | --- |
| `electron/browser` | Tabs and groups, addresses, bookmarks, downloads, the right-click menu, permissions |
| `electron/agent` | The agent, its chats, its mouse and keyboard, and the model providers |
| `electron/models` | Hugging Face search, downloads, and running downloaded models |
| `electron/workflows` | Running workflows |
| `electron/window.ts` | The window, its layout, and what each view may do |
| `src` | The toolbar and sidebar (React) |
| `shared` | Types used by both sides |
