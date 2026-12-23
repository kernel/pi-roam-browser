# Pi Roam Browser

Open a real Chromium tab beside your Pi Roam conversation. Ask Pi to try a workflow, use the page yourself at the same time, then point to the exact element you want changed.

![In Pi Roam, a reviewer pins a comment to the Explore button, sends it to Pi, and sees the button change to View route.](docs/demo.gif)

*The demo uses a local example page and a scripted agent.*

This fork adds Kernel to [Mario Zechner's shared browser](https://github.com/badlogic/pi-roam-browser), based on [Roland Kakonyi's plugin](https://github.com/rolandkakonyi/pi-roam-browser). All three use the same plugin name. Install only one.

## Install

In **Plugins → Add plugin**, paste the following source, review it and install:

```text
git:github.com/kernel/pi-roam-browser@main
```

Open a session with a working folder on **This device**. Click **+** next to **Chat** and choose **Browser**. If Chromium isn’t installed, choose **Connect your KERNEL account ☁️** to run in the cloud or **Install Chromium** to run locally. The plugin downloads Playwright's matching Chromium build on the Pi Roam server. It doesn't use your personal Chrome profile.

- **Requirements:** Pi Roam 1.10 or later in the 1.x series, network access for installation, and, for local browsing, a host that supports sandboxed Chromium. For Linux setup, see [Contributing](CONTRIBUTING.md#run-locally).
- **Updates:** `@main` follows the branch when you update the plugin. To stay on one version, replace `@main` with a commit. Install only sources you trust: plugin code runs on the server.

## Run the browser on Kernel

You can start a chat with “Open a Kernel browser.” If this project already uses Kernel, Pi opens it directly. Otherwise Pi shows the owner the Kernel settings. Select the vaults you need, choose **Save and open**, then tell Pi to continue. By default, settings belong to the Pi project or, outside a project, to that chat.

To set it up manually:

1. Connect from the setup screen or open **Browser settings** → **Kernel** → **Connect Kernel**. The Pi owner signs in once for this Pi. Select the Kernel project and approve the permissions on the consent page. Use HTTPS or localhost to open Pi.
2. Pick a profile or choose **New profile**. Changes to the selected profile are always saved on close. No profile means the next browser starts fresh. Choose Automatic, Direct or a saved proxy and check the vaults this project may use.
3. To reuse these selections, check **Use as default for new sessions**. This is opt-in and only available when you’re the only person with access. Personal sessions inherit the profile, proxy and vaults in effect when the chat was created. Changing or unchecking the default affects future chats only. Explicit project settings still take precedence.
4. **Save changes**, then **Open Kernel browser** or ask the main agent to open it. Saving replaces the browser configuration for the Pi project (or this session outside a project). It closes the project's open browsers. The local Chromium install is not needed.

Kernel runs a headful browser with automatic challenge handling. `localhost` is inside that browser's environment, not the Pi server. The pane streams the same page the agent operates. Local file transfer is unavailable. Use **Close browser** to release the session and save its profile; the pane alone does not keep it alive after 30 minutes of inactivity. Multiple chats can use the same profile, proxy and vaults at once. Each chat runs its own browser with separate tabs. Each browser saves on close, so one chat’s changes can overwrite another’s. **Disconnect** closes all Kernel browsers on this Pi and forgets the OAuth credential. It does not switch projects back to local browsing.

During a 1Password fill, Kernel temporarily disconnects the Browser pane. Pi reconnects to the same session automatically. Wait for the page to return before interacting; reconnecting does not repeat the fill.

**Personal defaults are not shared.** Giving another person, group or agent outside the session access stops the personal browser. Configure shared access separately.

**Share only with trusted participants.** Anyone with access to this Pi Roam session may access the browser's signed-in sites and use credentials from the selected vaults and profile. Selected vaults allow item changes, deletion, wallet and payment operations, subject to the permissions you grant. Use a dedicated vault. When Pi requests approval or credential collection, the owner opens the link in chat. Reading the vault does not post pending requests. Pausing prevents new agent calls and withholds pending results, but does not stop code already running in the browser.

Pi refreshes access automatically. If the connection drops after Kernel receives a refresh but before Pi receives the new credential, disconnect and reconnect in Browser settings. Reusing the previous credential would revoke the sign-in. Disconnecting clears the resource selections for all projects on this Pi.

For 1Password access requests, choose **Review in 1Password** in chat, then **Open 1Password** in your usual browser. The app asks you to approve or deny the request. If your browser does not prompt, use the copy button beside the chat link and paste the link into the address bar on a device with 1Password installed.

### Kernel agent tools

The main agent calls `rolandkakonyi__browser__kernel__open({})` in code mode. On the next request it gets the browser REPL, browser vaults, browser tasks and browser reports instead of the local tools. Configure individual switches under **Kernel browser tools**. The REPL executes persistent Node.js in the remote browser environment, not on the Pi server.

```js
const k = tools.rolandkakonyi__browser__kernel__repl;
const result = await k({ code: 'await gotoUrl("https://example.org"); await waitForElement("h1"); repl.write(await js(() => document.title))' });
for (const part of result.content ?? []) part.type === "image" ? image(part) : text(part.text);
```

Task creation links the current browser. A task made in this Pi session can link another browser for the same goal until plugin restart or disconnect. Reports are immutable: keep credentials, personal information and payment details out of them.

## Try it locally

> Open http://localhost:3000, try signing up with a test account, and check the console for errors.

Pi's browser tools open the pane without moving focus out of chat. You can also enter an HTTP(S) URL yourself. `localhost` means the machine running Pi Roam.

- **Use it together.** You and Pi work on the same page at the same time: click, type and scroll whenever you like. To keep Pi out, for example while you type a password, click **Pause Pi**: its browser tools stop across the project until you click **Resume**, also when you close the pane.
- **Type or paste a code.** Click the field in the Browser pane, even if the site already shows a caret. The outline shows when the page has keyboard focus. Press Escape to release it.
- **Use it on a phone.** Tap to click, swipe to scroll, pinch to zoom. Hold, then drag to select text or move something. Zooming only magnifies your view.
- **Give feedback.** Select **Annotate**, click an element or drag over a region, and save a comment. Edit or remove numbered comments before **Send to Pi**. Send drafts before closing the pane or switching conversations.
- **Inspect the page.** Open **Developer tools** for console messages, errors, network summaries or element inspection. Refresh to see new entries. Network summaries include URLs, not response bodies.
- **Transfer files.** Enter a Playwright selector and a project-relative path. Upload a regular file or save a download to a new file in an existing directory inside the working folder.

### Test a responsive layout

Drag the divider to change the page's actual viewport. Click the dimensions for mobile, tablet, desktop, custom sizes or rotation. A fixed viewport scales to fit the pane. Choose **Fit pane** to return to automatic sizing. Resizing pauses while you annotate.

<img src="docs/browser.png" width="800" alt="The Mobile preset shows a 390 by 844 CSS pixel viewport beside the agent's layout review.">

## Local browser limitations

- **Sessions on This device only.** Chromium runs on the Pi Roam server, as the server's user and on its network. A session that works in a sandbox or on another machine can't use it: the browser would give its agents a way out to the server and its local services, and file transfers would open the folder's path on the wrong machine.
- **Chromium is not part of the install.** The owner clicks **Install Chromium** once, and again when an update brings a newer Playwright. Agents can't install it.
- **Linux may need system libraries.** If Chromium reports `error while loading shared libraries`, run this once on the server, in the plugin's folder: `sudo npx playwright install-deps chromium`.
- **It reaches what the server reaches,** `localhost` and the local network included. There is no list of allowed sites. That adds little where Pi has a shell on the server anyway. In a session where you switched the shell off, switch **Browser tools** off too, and share it only with people who may use the browser: the switches stop agents, not the pane.
- **One page, one size.** Everyone watching a conversation's tab sees the same page. With **Fit pane**, it takes the size of the pane opened or resized last.
- **No phone keyboard on the page.** The page is a picture, so tapping one of its text fields doesn't open the keyboard. The address bar works. Ask Pi to fill in the field, or use a hardware keyboard.
- **Pictures only.** No sound, at most 30 frames a second, and text is slightly soft while the page moves.
- **Restarts close tabs.** So do plugin updates and 30 minutes without interaction. Sign-ins and site data stay.

## Before you sign in locally

**Everyone who may message the session can use its browser,** with the project's sign-ins: where Pi has a shell on the server, they could ask it to do the same. Viewers can't. Moving files from the pane needs hands-on access to This device, and only the owner installs Chromium.

**Use test accounts.** Conversations have separate tabs but share a project's sign-ins and site storage. The conversation picker switches between the main agent and its subagents. A session without a project has its own profile. After 30 minutes without interaction Chromium closes, discarding tabs but keeping site data in `rolandkakonyi.browser/` under Pi's data directory.

**Check the whole screen before sending.** Each comment includes a full viewport JPEG, the URL, coordinates and available DOM and style details. Previously sent messages can be seen if you share the session later.

Unless you pause Pi, it can read everything you do in the page. **Pause Pi** stops browser tools, not scripts already running or other tools such as the shell. Read the [security boundaries and private reporting instructions](SECURITY.md) before using authenticated sites.

## Local agent tools

Pi Roam exposes `rolandkakonyi__browser__tools` through code mode. Use **Browser tools** in Settings to switch individual tools off. `evaluate` executes arbitrary JavaScript expressions, including promises, in the active page. It can read or change authenticated site data. Disabling it does not prevent other interactions with signed-in sites.

```js
await tools.rolandkakonyi__browser__tools__navigate({ url: 'http://localhost:3000' });
text(await tools.rolandkakonyi__browser__tools__read({}));
text(await tools.rolandkakonyi__browser__tools__diagnostics({ panel: 'errors' }));
image(await tools.rolandkakonyi__browser__tools__screenshot({}));
```

## Contribute

See [Contributing](CONTRIBUTING.md) for setup and tests. [Report a bug or suggest a feature](https://github.com/rolandkakonyi/pi-roam-browser/issues/new/choose). Report security concerns [privately](https://github.com/rolandkakonyi/pi-roam-browser/security/advisories/new).

## License

<img src="docs/icon.svg" width="32" align="left" alt="">

[MIT](LICENSE). Pi Roam Browser is an independent plugin for Pi Roam.
