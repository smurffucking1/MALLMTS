# Model Multi

Many AI chat accounts — across Claude, DeepSeek, ChatGPT, Gemini and other sites — in one window, each with its own isolated session.

**Why:** if you use more than one AI account (work, personal, research) or bounce between models, the normal flow is log out, log in, wait, repeat. Model Multi gives every profile its own persistent browser session, so they all stay signed in and switching is just a click. When one profile runs out of usage, auto handoff writes the conversation to a file, summarises it, and continues on the next profile that still has usage.

## What it does

- **Isolated sessions per profile** - each profile runs in its own Electron session partition (`persist:claude-account-<id>`), so cookies and local storage never leak between accounts.
- **Any supported chat site** - add a profile, pick its website: Claude, DeepSeek (default), ChatGPT, Gemini, Grok, Kimi, Qwen, Mistral, Perplexity or Z.ai (GLM). Each profile loads that site and is labelled with a small service badge in the sidebar.
- **Instant switching** - click a profile in the sidebar or press a shortcut. No logout, no login.
- **Logins survive restarts** - sessions are persistent, so profiles stay signed in across app restarts.
- **Add, rename, remove** - names are local labels; removing a profile deletes its saved session data.
- **No password handling** - the app never sees or stores your passwords. You sign in on the site's own pages (or an OAuth provider), and Chromium keeps the resulting session per profile.
- **Four themes** - Light, Dark, Midnight and Sepia. Cycle with the palette button at the bottom of the sidebar or pick one from View > Theme. The choice is saved and the account pane background follows it.
- **Memory brief across profiles** - save a short handoff note per profile plus one shared brief that applies everywhere. Scan the open page to build a brief automatically, then insert the combined brief into any profile's chat box without sending it.
- **Agentic memory (auto-extracted facts)** - first-person statements in the user's own messages are parsed into typed facts per profile (preference, decision, habit, profile detail, note) with duplicate-safe keys. They are collected on Scan page, Extract from page and during handoff, can be added or removed by hand, and the facts most relevant to the current task are injected into handoffs, **Insert into chat** and **Copy** within a token budget.
- **Chat website summariser (free, no API key)** - the default summariser runs through a hidden new chat in any signed-in profile you choose (DeepSeek is used first when you have one — free web usage, e.g. the 4.1 Flash model; otherwise the current or first available profile such as Claude). It sends the page/conversation text there and reads the reply back without disturbing your visible conversation. OpenAI-compatible API endpoints (with OpenAI, Ollama, OpenCode Go and OpenCode Console presets) and a built-in offline extractive summariser remain available as options. **Test summariser** in the AI tab runs the saved engine on a short note and prints the reply or the exact error.
- **Auto handoff on usage limits (off by default)** - if you turn it on, the app watches open profiles for usage-limit notices, saves the conversation to a Markdown file and summarises it. Auto-switch and auto-send are separate opt-ins.
- **Export / import login tokens (and browser cookies)** - save the active profile's site session cookies (plus local storage) to a JSON file and import them into another profile of the same site, for example after moving to a new machine. You can also import cookies exported from your normal browser (Cookie-Editor JSON or a Netscape cookies.txt file) to sign a profile in without retyping the password, and for DeepSeek paste its `localStorage.userToken` from your browser's DevTools so the imported login actually takes effect. Import replaces the profile's session for that site and reloads the page.

## Settings and API keys

Open **Settings** with the gear in the top bar or Ctrl+,. Saved keys go to `provider-credentials.json` in the user-data folder, encrypted with the OS keychain when one is available; environment variables are used when no key is saved. **Use as default model** routes summaries and handoff briefs through that provider. Replicate, AWS Bedrock and Vertex AI credentials can be stored but are not used for requests yet.

## Requirements

- Node.js 20 or newer and npm (npm ships with Node). It was developed with Node 24; newer versions are fine.
- Windows, macOS or Linux.
- Internet access to reach the chat site(s) you add. For the chat-website summariser engine, at least one signed-in profile (any supported site; DeepSeek is preferred when present).

## Quick start

```bash
cd claude-multi
npm install
npm start
```

There is no build step - `npm start` launches Electron directly. `npm run smoke` runs a quick automated smoke test against a throwaway profile.

## First run

1. Click **Add account** (or press Ctrl+T), give it a name like "Work", and pick its **Website** — DeepSeek is preselected, or choose Claude, ChatGPT, Gemini and so on.
2. The new profile becomes active and loads its site on the right. Sign in there as you normally would.
3. Add more profiles the same way (on the same or different sites) and sign each one in once.
4. Switch between them by clicking in the sidebar or with Ctrl+1-9. Each profile keeps its own session, so switching is instant. The sidebar subtitle shows the page title; when a chat isn't loaded it shows the site name.

### Bringing a login over from your normal browser

1. In Chrome, Edge or Firefox, sign in to the site (for example `claude.ai`).
2. Install **Cookie-Editor** (export as JSON) or **Get cookies.txt LOCALLY** (export as Netscape `.txt`). Keep the site's tab open, click the extension, choose Export / Copy, and save the file. (Browsers lock and encrypt their live cookie databases, so a cookie-export extension is the reliable way to grab them.)
3. In Model Multi open the profile you want to sign in, press Ctrl+Shift+M, go to the **Login tokens** tab and click **Import into current account** (or use the profile's `⋯` menu → Import Login Tokens). Pick the exported file.
4. The app keeps only cookies for that profile's site, replaces its existing cookies for that site and reloads the page.
5. **DeepSeek only:** DeepSeek decides whether you are signed in from `localStorage.userToken` as well as the `ds_session_id` cookie, and cookie exports never contain local storage. While still signed in at `chat.deepseek.com` in your normal browser, press F12 → **Console** (type `allow pasting` first if Chrome/Edge asks), run `copy(localStorage.getItem('userToken'))` — the console prints `undefined` after `copy()`, which is normal because `copy` has no return value; the token itself is on your clipboard. Then in Model Multi's **Login tokens** tab (with the DeepSeek profile active) click the box under **DeepSeek extra step**, press Ctrl+V and click **Apply browser local storage**. The profile navigates to `chat.deepseek.com` and should load signed in. (No console: DevTools → Application → Local Storage → `https://chat.deepseek.com`, copy the `userToken` value; or check your clipboard by running `copy(localStorage.getItem('userToken'))` and pasting somewhere safe.) If the site still shows signed out after both steps, make sure the cookie was imported too, then sign in once inside the profile.

## Home and History

**Home** (shown at launch) lists accounts six to a row, with search, website and status filters, and pages of 60. **History** lists recent handoffs. Both are temporary views: opening an account or pressing Escape closes them. They read the existing `id`, `name`, `color` and `service` fields; the storage format and session partitions are unchanged.

Accounts are ordered by website. Tick cards to put them in a group, then filter by group. Groups are stored in `account-groups.json` in the user-data folder, not in the account records, so `state.json` and older builds are unaffected.

**Synthetic test accounts:** choose 100 or 500 test rows on Home to check the grid at scale. They are marked SYNTHETIC, have mixed simulated statuses, exist in memory only, and cannot be opened, exported or routed to.

## Rulesets

Settings → Rulesets lists the JSON files in `rulesets/`, shows validation errors, and lets you edit, save and activate them. To add one, copy `rulesets/default.json` to a new file, give it a unique `id`, and press Reload. `rulesets/schema.json` describes the shape: `version` (semver), `id`, `description`, `strategy` (`fill-first`, `round-robin`, `health-aware`, `quota-aware` or `random`), `providers` (`provider` and `models`), `fallbackOrder` (declared providers only), `pricing` (USD per million tokens) and `budget`. The active id is kept in `ruleset-active.json` in the user-data folder.

The app currently uses `providers` (chat model picker) and `pricing` (cost estimates). `strategy`, `fallbackOrder`, `budget`, `pacing` and `apiKeyEnv` are stored and checked but **nothing acts on them**. API keys come from Settings or the standard environment variables. Check prices against each provider; they go stale.

## Usage

The top bar shows tokens used on official API calls in the last 24 hours (connection tests, API summaries and API chat). Click it for requests, cost and an hourly sparkline. Web-session chats are not counted. Cost is an estimate from the active ruleset's `pricing`; models without a price count as $0. Events are stored in `usage.json` in the user-data folder (newest 50,000).

## API chat

**New chat** in the top bar opens a chat that uses official API keys, saved in Settings → Providers or set as environment variables. It streams replies from OpenAI-compatible endpoints only; Anthropic appears in the picker as not yet supported. The picker lists the active ruleset's providers and models. API use is billed by the provider, separately from any chat subscription. History is searchable and stored unencrypted in `chat-history.json` in the user-data folder.

## Scope

In the app: isolated web sessions per account, the existing opt-in handoff (off by default), Home and History views, editable rulesets, API usage tracking, and API-key chat for OpenAI-compatible providers.

Not in the app: limit-triggered rotation or routing engines, request pacing or per-account proxies, circuit breakers on web-session limits, Copy Token or bulk credential export, and headless driving of web logins in API chat.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| Ctrl+1 ... Ctrl+9 | Switch to profile 1-9 |
| Ctrl+Tab / Ctrl+Shift+Tab | Next / previous profile |
| Ctrl+T | Add account |
| Ctrl+B | Toggle sidebar |
| Ctrl+R | Reload the active profile |
| F5 | Reload the active profile page |
| Ctrl+Shift+M | Open Memory brief & AI tools |
| Ctrl+Shift+H | Open Auto handoff tab |
| F12 | Developer tools |
| Alt+Left / Alt+Right | Back / forward inside the profile page |

Ctrl+1-9 only covers the first nine profiles; use Ctrl+Tab beyond that. On macOS the menu shortcuts use Cmd instead of Ctrl.

## Themes

Click the theme button (next to the collapse arrow at the bottom of the sidebar) to cycle Light → Dark → Midnight → Sepia, or use **View > Theme**. The selected theme is stored in `state.json` and also tints the background behind profile pages while they load.

## Memory & tools

Open **Memory & tools** with the brain button in the sidebar footer (or Ctrl+Shift+M). It has four tabs:

- **Memory brief** - a per-profile brief for the active profile and a shared brief that is added to every profile. **Scan page** reads the visible text of the open profile page and writes a compact bullet brief into the active profile (it replaces that profile's existing brief) and mines your messages for facts. **Insert into chat** pastes the shared brief, the active profile's brief and its relevant facts into the page's message box without sending it. **Copy** copies the combined text. **Pull context from another profile** appends another profile's saved brief so context can travel across accounts. Unsaved edits are kept when you switch tabs or close the dialog.
- **Agentic memory** - the facts list under the brief shows what was extracted from this profile's messages (Preference, Decision, Habit, Profile, Note). **Extract from page** reads only your own messages on the open page and saves any new facts without needing the AI summariser; **Add fact** stores one manually; the `×` button removes a fact; **Clear facts** wipes this profile's facts. Same-key statements update in place instead of piling up, and each profile keeps up to 80 facts.
- **AI summarizer** - choose the engine used by Scan page, automatic handoff and **Test summariser**:
  - **Chat website** (default) - opens a hidden new chat in a signed-in profile (DeepSeek first when present, then the current profile, then the first profile not paused at a usage limit; the dropdown lets you pin any profile). It types the text into that site's composer (`claude.ai/new`, `chat.deepseek.com`, `chatgpt.com` and so on), waits for the reply and reads it back. Your visible conversation is untouched, but the summary chat appears in that profile's site history and counts toward its usage. Each profile's site-specific assistant selector is used. No API key needed.
  - **OpenAI-compatible API** - any `/chat/completions` endpoint with a model name and optional key. Presets fill in OpenAI, local Ollama, **OpenCode Go** (`https://opencode.ai/inference/go/openai/v1`, e.g. `deepseek-v4.1-flash`) and **OpenCode Console** (`https://opencode.ai/inference/openai/v1`, e.g. `deepseek-v4.1-flash-free`). Keys starting with `oc_sk_` are OpenCode keys: if the base URL is still the OpenAI/DeepSeek placeholder it is switched to OpenCode Go on save, and requests to `opencode.ai` send the stable `x-opencode-session` header the Go gateway requires. Provider error messages (such as a Go monthly usage limit or empty balance) are shown verbatim.
  - **Local** - the built-in extractive summariser (free, offline, no network).
  - **Fallback order** - if the chosen engine fails, the other AI route is tried (chat website ↔ API when it is configured), and the built-in local brief is kept only if both fail. **Test summariser** runs only the saved engine on a short test note so you can see whether it works and why not.
- **Auto handoff** - toggles for auto watching, auto switching and auto sending; **Hand off active profile now**; open the last transcript file or the handoff folder; copy the last continuation prompt; a summary of the most recent handoff (from/to, trigger, file, result, brief source); a list of profiles currently paused at a usage limit with their parsed reset time; **Clear limit flags** to release those locks after a false positive or plan upgrade; and recent handoff history (last 20, newest 8 shown) with **Clear history**.
- **Login tokens** - export the active profile's site session to a JSON file, or import one into the active profile. Import also accepts cookies exported from your normal browser: **Cookie-Editor** "Export as JSON" (an array of cookie objects, or `{ "cookies": [...] }`) and Netscape **cookies.txt** files from **Get cookies.txt LOCALLY** / curl. Sign in to the site in Chrome, Edge or Firefox, export its cookies, then pick that file here: only cookies for the profile's own site are applied (a wrong-site export is rejected with a clear message), the old cookies for that site are replaced and the page reloads signed in. **DeepSeek also needs local storage:** paste the `localStorage.userToken` value copied from your normal browser's DevTools console into **Apply browser local storage** on the same tab — a cookie-only import leaves DeepSeek showing its login screen, because that site reads the login token from local storage. The box also accepts a JSON object of localStorage entries or a Model Multi-style `{ "localStorage": {...} }` snapshot, and works for any site that keeps state in local storage. The same actions are in each profile's `⋯` menu and under File > Export / Import Login Tokens. Exported files contain cookies that sign in to that account: keep them private like passwords.

Briefs, AI settings and handoff settings live in `state.json`. When the OS keychain is available (Windows DPAPI, macOS Keychain, Linux libsecret), the optional API key is encrypted at rest with Electron `safeStorage` (`ai.apiKeyEnc`) and never written in plain text; older `state.json` files with a plaintext key are migrated on load. If no keychain is available the key falls back to plain text, so only configure a key you are comfortable keeping on this machine.

## Auto handoff

**Off by default.** Watching, auto-switch and auto-send all start unchecked. Settings you already saved are left as they are, so check the Auto handoff tab if you have used the app before. Switching accounts automatically at a usage limit can breach a provider's terms.

While profiles are open on their chat sites, the app checks the visible page text every 4 seconds for usage-limit notices (Claude and general/DeepSeek-style "daily limit / free usage used up / try again tomorrow" wording). Detection is heuristic — if a site changes its wording or the notice is hidden, click **Hand off active profile now** in the Auto handoff tab (or use Tools > Auto Handoff…).

When a limit is detected on a profile:

1. **Save** - the conversation is read from the page (existing message bubbles, the last prompt, or the page text as a fallback) and written immediately to a Markdown file in `Documents\Model Multi\handoffs\` (or the app's user-data `handoffs` folder if Documents is unavailable). The file has the last prompt, a continuation brief and the full conversation.
2. **Summarise** - the AI summarizer engine from the AI tab condenses the conversation into a 5-10 bullet brief (if it fails, the other AI route is tried, then a local extractive fallback). The brief is also saved as the profile's memory brief. At the same time the user's own messages are mined for agentic-memory facts; the facts most relevant to the last prompt and brief are added to the transcript file and continuation prompt (within a small token budget).
3. **Continue** - if auto-switch is on, the next profile (cycling through the sidebar order, preferring one that still has usage and skipping any already showing a limit) is activated. The continuation prompt — handoff brief + last prompt + path to the full transcript — is inserted into its chat box. With auto-send on, the send button is clicked (or Enter dispatched) and the app checks the composer emptied so it never double-sends; otherwise the text is left in the box for you to review and send.
4. **Record** - the result is saved in `state.json` (`handoff.last`), appended to the handoff history (`handoff.history`, last 20) and shown in the Auto handoff tab. The profile that hit the limit gets a red "Usage limit reached" marker in the sidebar until it no longer shows the limit.

**Automatic unlock (quota-lock reset).** When the limit notice states when usage returns ("try again in 2 hours 30 minutes", "resets at 5:00 PM", "try again tomorrow", "3 小时后再试"), the app records that reset time and shows it next to the paused profile. The lock is released automatically once that time passes, the profile is reloaded and it becomes eligible for handoff again. If the notice gives no reset time, the lock lasts until the page stops showing a limit or you press **Clear limit flags**.

Notes: summaries are generated from the page's own message DOM, so site-specific selectors for Claude, DeepSeek, ChatGPT and generic `contenteditable`/`textarea` composers are supported. Handoff transcript files contain the full conversation — keep them private. Auto handoff is heuristic, so always check the result shown in the tab.

## How it works

- The Electron main process (`main.js`) owns the window, the profiles, the site registry and the app state.
- Each profile gets a `WebContentsView` lazily - only when it is first added or activated - loaded with its site's URL from the `SERVICES` registry.
- Each view uses its own persistent partition, `persist:claude-account-<id>`, so sessions are fully isolated. Partition names are kept from the earlier Claude-only version so existing saved logins keep working.
- Only the active profile's view is attached to the window; the others stay alive in the background, which is why switching is instant.
- The sidebar is a small HTML shell (`ui/index.html`, `ui/app.js`) talking to the main process through a preload bridge (`preload.js`).
- State (profile names, services, active profile, sidebar width, window bounds, theme, memory briefs, AI settings, handoff settings and last handoff) is saved to `state.json`.

## Where your data lives

Everything is stored in Electron's user-data folder:

- Windows: under `%APPDATA%`
- macOS: under `~/Library/Application Support`
- Linux: under `~/.config`

Inside it:

- `state.json` - the profile list (names, ids and services), the active profile, sidebar width, window bounds, theme, memory briefs (shared + per profile), agentic-memory facts per profile, AI summarizer settings (engine, pinned web-summary profile, base URL, model, API key encrypted with the OS keychain via `ai.apiKeyEnc` when available, otherwise plain text) and handoff settings, last record and history.
- The Chromium storage for each profile's `persist:claude-account-<id>` partition - cookies, local storage and cache, i.e. the actual signed-in sessions.

Handoff transcripts are written outside user-data, to `Documents\Model Multi\handoffs\`.

Removing a profile in the app wipes its partition's storage and cache, so its login is gone too.

Uninstalling the app may leave this folder behind. To delete it manually, close the app first, then remove the folder. **Warning:** this signs you out of every profile, and you will have to sign in again.

## Troubleshooting

- **Google/Apple sign-in refuses to work.** Some providers block sign-in from embedded browsers. Model Multi opens OAuth popups inside the app in a separate window and includes a small google.com-only shim for Google popups, but a provider may still refuse. If the site offers email sign-in, use that instead.
- **A site shows its mobile or error page.** Press Ctrl+R (or F5), check your internet connection, and open DevTools (F12) to see what failed.
- **The summariser fails or falls back to the local brief.** Open Tools > AI summarizer and press **Test summariser** — it shows the reply or the exact error from the saved engine. For the chat website engine make sure the pinned/Auto profile is signed in on its site (Claude profiles are used when there is no DeepSeek profile, and each summary uses a little of that profile's usage). For the API engine check the base URL and model: OpenAI keys need `https://api.openai.com/v1`, while `oc_sk_…` keys are OpenCode keys and need the OpenCode Go preset (`https://opencode.ai/inference/go/openai/v1`); an OpenCode Go monthly limit or empty Console balance is reported verbatim. Scan page's status line shows the combined failure reason when both routes fail and a local brief is kept.
- **Wrong profile name.** Use the menu next to the profile in the sidebar and choose Rename. The name is a local label only.
- **Everything is logged out.** Check that you did not clear the partition data or delete the user-data folder (see above). If it is gone, sign in again on each profile.

## Notes

- This is an unofficial hobby app. It is not affiliated with Anthropic, DeepSeek or any other chat provider.
- Use it in line with each site's terms of service.
- One session per profile - do not share an account between people.
- No telemetry from the app itself: nothing is collected or sent anywhere beyond the normal chat-site traffic, the website summariser reply generated through your own signed-in profile when summarising, and the optional API summarizer request you trigger when an API endpoint is configured.
- Login export files and any API key in `state.json` are sensitive; treat them like passwords. The API key is encrypted at rest when the OS keychain is available, but login export files are plain JSON by design so they can be moved between machines.
- Memory briefs and facts are only sent to a site when you press Insert into chat, Copy (clipboard only), hand off, or when you send that message; scanning a page for a brief sends its text to your chosen summariser (the signed-in profile used for the hidden web chat, or the API endpoint you configured). Fact extraction itself is local (regex over your own messages) and never calls an AI.

## Project layout

```text
claude-multi/
├─ main.js                 Electron main process: window, profile views, sessions, services, state, menu, memory/AI/login/handoff handlers
├─ preload.js              Bridge between the sidebar UI and the main process
├─ google-auth-preload.js  Small google.com-only shim so Google sign-in popups work in the app
├─ ui/
│  ├─ index.html           Sidebar shell and empty state
│  ├─ styles.css           Sidebar, dialogs and theme styles
│  └─ app.js               Sidebar rendering, dialogs, profile menu, Memory & tools dialog
└─ package.json            App metadata, Electron dependency, start and smoke scripts
```
