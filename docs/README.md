# EvenHub-LocalLLM

A voice-driven AI assistant app for the [Even Realities G2](https://www.evenrealities.com) smart glasses. Speak a menu option, speak your query and read the reply on your G2s, all on your own infrastructure. You can also open the chats saved in your open-webui and pick up where you left off.

---

> **Development note:** This app was developed entirely using [Claude](https://claude.ai) by Anthropic through an iterative, conversation-driven development process. Every line of TypeScript, every architectural decision, and every UI refinement was produced collaboratively with Claude. The Even Hub SDK, simulator, and platform are the work of Even Realities.

---

## What this app does

Local LLM connects your Even Realities G2 smart glasses to a self-hosted [open-webui](https://github.com/open-webui/open-webui) instance running on your own hardware. You speak a voice command to select a menu option, speak your query, and the response from your chosen model is displayed on the glasses. No third-party cloud AI services are used. Your voice data and queries go to your server and nowhere else.

The app is designed around a specific, proven stack:

- **Even Realities G2** glasses + Even Realities iPhone app
- **open-webui** — self-hosted LLM frontend with built-in Whisper STT
- **Tailscale** — secure private network to connect your phone to your server over HTTPS

If you are not running this stack, this app will not work for you.

---

## Prerequisites

Before installing the app, you need the following in place:

### Hardware
- Even Realities G2 glasses, paired and working with the Even Realities iPhone app
- A server (Linux, Windows, or Mac) with a GPU capable of running local LLMs — an RTX 3080 or equivalent is a reasonable minimum for useful model sizes

### Software stack
- [open-webui](https://github.com/open-webui/open-webui) installed and running on your server. This version was tested with 0.10.2 and 0.14.3
- [Ollama](https://ollama.com) (recommended) or another OpenAI-compatible backend connected to open-webui
- [Tailscale](https://tailscale.com) installed on both your server and your iPhone
- An Even Hub developer account at [evenhub.evenrealities.com](https://evenhub.evenrealities.com)

---

## Stack setup

### 1. Install and configure open-webui

Follow the [open-webui installation guide](https://docs.openwebui.com) for your platform. The quickest path on Linux with an Nvidia GPU is:

```bash
pip install open-webui
open-webui serve --port 3000
```

This guide uses port `3000`. Without `--port`, `open-webui serve` uses `8080`. Once running, open it in a browser and create an admin account.

**Enable Whisper STT:**

1. In open-webui, go to **Admin Panel → Settings → Audio**
2. Under Speech to Text, select **Whisper** as the backend
3. Choose a Whisper model size — `base` or `small` is fast enough for real-time use; `medium` gives better accuracy
4. Save settings

**Pull a router model:**

The app uses a small, fast model to route your voice commands to the right menu option. Pull one via Ollama:

```bash
ollama pull qwen2.5:0.5b
```

Then in open-webui, go to **Workspace → Models** and create a new model called `router-model` (or any name you choose — you will enter it in the app settings). Set its base model to `qwen2.5:0.5b` and give it the following system prompt:

```
You are a voice command router. Your only job is to read a voice transcript
and return exactly one routing key — nothing else. No punctuation, no
explanation, no preamble.

Valid routing keys:
- VOICE_ASSISTANT
- NEW_EMAIL
- SMART_QUERY
- UNKNOWN

Rules:
- If the user's input clearly matches one of the options, return that key.
- If the input is ambiguous, too short, or matches nothing, return UNKNOWN.
- Your entire response must be a single word from the list above.

Menu option mappings (update these to match your configured options):
- VOICE_ASSISTANT: "voice assistant", "chat", "ask a question"
- NEW_EMAIL:       "new email", "write an email", "compose"
- SMART_QUERY:     "smart query", "deep query", "reasoning"
```

Replace the routing keys and trigger phrases to match whatever menu options you configure in the app. The router model only needs to return one keyword, so a 0.5B model is sufficient and very fast.

**Pull your query models:**

Pull whichever models you want to use for actual queries:

```bash
ollama pull llama3.1:8b
ollama pull gemma3:12b
# etc.
```

**Generate an API key:**

In open-webui, go to **Settings → Account → API Keys** and create a new key. Copy it — you will need it in the app settings.

---

### 2. Set up Tailscale

Tailscale creates a secure private network (a "tailnet") between your devices. Your iPhone and your server will communicate over this network without exposing your server to the public internet.

**On your server (Linux example):**

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

Authenticate via the URL it prints.

**On your iPhone:**

Install the [Tailscale app](https://apps.apple.com/app/tailscale/id1470499037) from the App Store and sign in with the same Tailscale account.

**Enable HTTPS on your server:**

Tailscale provides free HTTPS certificates for nodes on your tailnet. Enable it:

```bash
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
```

This proxies HTTPS traffic on port 443 to your local open-webui on port 3000. Get your Tailscale hostname:

```bash
tailscale status
```

Your open-webui instance is now reachable at `https://your-machine.your-tailnet.ts.net` from any device on your tailnet, including your iPhone. Verify this by opening that URL in Safari on your iPhone before proceeding.

---

## Installing the app

### Option A: Install from Even Hub (recommended)

Search for **Local LLM** in the Even Hub section of the Even Realities iPhone app and install it directly.

### Option B: Build from source

Clone this repository:

```bash
git clone https://github.com/axchristie/EvenHub-LocalLLM.git
cd EvenHub-LocalLLM
npm install
```

For development with the simulator:

```bash
npm run dev
npx evenhub-simulator http://localhost:5173
```

To sideload directly to your glasses:

```bash
npm run dev
npx evenhub qr --url http://<your-local-ip>:5173
```

Scan the QR code with the Even Realities iPhone app.

To build and pack for private distribution:

```bash
npm run build
evenhub pack app.json dist -o localllm.ehpk
```

Upload `localllm.ehpk` to [evenhub.evenrealities.com](https://evenhub.evenrealities.com) and share the private link.

---

## Configuring the app

On first launch, the Even Realities iPhone app displays a settings form. Fill in all fields, then tap **Test Connection**. It checks what you typed: the chat address with your router model, speech-to-text, and saved chats. When all three say OK, tap **Save & Start**.

### Connection settings

| Field | Value |
|---|---|
| **Chat Endpoint** | `https://your-machine.your-tailnet.ts.net/api/chat/completions` |
| **Chats Endpoint** | `https://your-machine.your-tailnet.ts.net/api/v1/chats/new` |
| **STT Endpoint** | `https://your-machine.your-tailnet.ts.net/api/v1/audio/transcriptions` |
| **API Key** | Your open-webui API key |
| **Router Model** | The model ID of your router workspace model (e.g. `router-model`) |

### Menu options (up to 5)

Each option has the following fields:

| Field | Description |
|---|---|
| **Enabled** | Toggle the option on or off |
| **Router Key** | The exact keyword your router model returns (e.g. `VOICE_ASSISTANT`) — must match your system prompt exactly |
| **Menu Name** | Name shown in the glasses menu, up to 20 characters. Leave blank to use the router key |
| **Display Label** | Text shown on the glasses when this option is selected (e.g. `Voice Assistant\nSpeak your query.`) |
| **Model** | The open-webui model ID to use for queries under this option (e.g. `llama3.1:8b`) |
| **Multi-turn** | Allow follow-up queries within the same session |
| **Save chat** | Save the conversation to open-webui after every reply, so you can open it later in the browser or under **Chats**. When this is off, the app saves nothing |

Settings are saved to local storage and persist between sessions. Tap **⚙ Edit Settings** in the iPhone app at any time to update them.

---

## How to use the app

Launch the app from the Even Realities iPhone app. From that point, everything is controlled via the G2 glasses.

**On the glasses:**

| Gesture | Effect |
|---|---|
| Speak (auto) | Menu listening starts immediately — speak a menu option |
| Silence (~2s) | Recording stops automatically |
| Single tap | Follow up (multi-turn and saved chats) / return to menu (single-turn) / try again after an error |
| Tap, then press and hold | Open the glasses menu: pick any menu option directly, open your saved chats, or return to the main menu |
| Swipe down / up | Next / previous page of a reply or saved chat |
| Double-tap | Exit the app, or go back one level inside Chats |

The app adapts automatically to background noise — it measures ambient sound levels at the start of each recording and sets the silence threshold relative to your environment. It works in quiet rooms and noisy environments like moving cars.

### Saved chats

Pick **Chats** in the glasses menu to browse the chats saved in open-webui, including those started in the browser.

- The list follows open-webui's sidebar: chats that aren't in a folder come first, newest at the top, and sorted chats are inside their folders. **Older chats** and **Pinned** appear when there are any.
- Swipe to move through the list and tap to open. To go up a level, double-tap or choose **Back** at the bottom of a list.
- A chat opens on its latest reply. Page numbers count through the whole chat, so `80/85` means there are 79 pages above: swipe up to read them.
- Pages with a **You asked** line across the top are yours. Pages without it are the model's.
- Images and attached files appear only as a marker, such as `[Image]`.

**To ask a follow-up**, tap on any page and speak. You don't have to go to the last page first, and the page you're on stays in view while you talk.

- The model gets the whole conversation, whichever page you were on, along with any instructions set on the chat or its folder. It doesn't get attached images or files.
- The model that wrote the latest reply answers.
- The question and reply are always saved to the end of that chat in open-webui. The **Save chat** setting only applies to new conversations.
- Double-tap to cancel and stay on the same page.
- If something goes wrong, the reason appears at the bottom of the screen: tap to try again without repeating your question. **Not saved** means the reply arrived but isn't in the chat yet, so tap to save it.

No extra settings are needed: the app uses the server address from your **Chats Endpoint**.

---

## Interaction model

```
App launches → menu listening starts automatically
       │
       ▼
User speaks menu option (e.g. "voice assistant")
       │
       ▼
Router model maps speech → routing key → menu option selected
       │
       ▼
Query listening starts → user speaks query
       │
       ▼
Audio → Whisper STT → transcript → chat completion → reply displayed on G2s
       │
  ┌────┴────────────────────┐
  │                         │
Single-turn              Multi-turn
Tap → menu            Tap → follow up
                    Glasses menu → main menu
```

---

## Troubleshooting

**"Not recognised" after speaking a menu option**
Your router model returned `UNKNOWN` or something that didn't match any enabled option key. Check that your system prompt lists the exact routing keys you've configured in the app, and that the router model is small and fast enough to follow instructions reliably. `qwen2.5:0.5b` is recommended.

**"STT 405 Method Not Allowed"**
Your STT endpoint path is wrong. Confirm it is `/api/v1/audio/transcriptions` (not `/api/audio/transcriptions` or `/v1/audio/transcriptions`). Also confirm Whisper is enabled in open-webui's Audio settings.

**"STT 500" errors (intermittent)**
The app retries once automatically. If it persists, the audio recording may be too short — hold your thought slightly longer before pausing. The minimum recording length is ~1 second.

**Recording never stops (especially in a car)**
The silence detector is adaptive but has limits in very loud environments. In the app settings, move **Silence sensitivity** towards *Less sensitive*. If it stays unreliable, turn on **Manual stop** and tap when you have finished speaking.

**Recording stops before you finish**
In the app settings, move **Silence duration** towards *Longer pause*.

**"Not saved" after a reply**
The reply arrived, but open-webui could not save it. In a multi-turn conversation, just carry on: the next save includes it. Otherwise, tap to try again.

**Chats shows an error, or folders are missing**
Chats uses the server in your **Chats Endpoint**, so check that address first. If your open-webui limits which endpoints API keys can use, it also needs to allow `/api/v1/chats` and `/api/v1/folders`. Folders are left out of the list if they are switched off in open-webui.

**"Model not found" after a follow-up**
The model that wrote the chat's latest reply is no longer available in open-webui. Send one message with another model in the browser, then open the chat again on the glasses.

**"Load failed" or network errors in the simulator**
CORS. The simulator runs in a browser WebView subject to CORS restrictions. Add a Vite dev proxy in `vite.config.ts` pointing to your open-webui host. This is not needed on real hardware.

**App works on phone but not after locking the screen**
Ensure the Even Realities iPhone app has background app refresh enabled in iOS Settings, and that your iPhone's Low Power Mode is off. The app is built to handle foreground/background transitions but iOS may still restrict it in some battery-saving configurations.

---

## Project structure

```
├── src/
│   ├── main.ts          # App logic — glasses display, audio pipeline, routing
│   ├── chats.ts         # Reads saved chats and folders, and saves follow-ups
│   └── text.ts          # Turns replies into pages that fit the glasses
├── index.html           # Settings UI rendered in the Even Realities iPhone app
├── app.json             # Even Hub manifest
├── vite.config.ts       # Vite config (includes dev CORS proxy)
└── package.json
```

---

## Acknowledgements

- Built with the [Even Hub SDK](https://hub.evenrealities.com) by Even Realities
- AI pipeline powered by [open-webui](https://github.com/open-webui/open-webui)
- Speech-to-text via [Whisper](https://github.com/openai/whisper) (via open-webui)
- Secure networking via [Tailscale](https://tailscale.com)
- **Developed entirely with [Claude](https://claude.ai) by Anthropic** — every line of code, every architectural decision, and every UI refinement in this project was produced through a collaborative conversation with Claude

---

## Licence

MIT
