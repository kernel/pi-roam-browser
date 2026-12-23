# Changelog

## [Unreleased]

### Added

- **Use as default for new sessions** remembers the selected Kernel profile, proxy and vaults for new personal chats. Shared chats require explicit configuration.

- Run a project's browser on Kernel instead of this device. Connect with OAuth, select or create profiles and vaults, and choose a proxy in the Browser pane. The main agent gets Kernel's browser REPL, vaults, tasks and reports during the session.

### Changed

- Click a page field to type or paste. The frame outline shows when the browser has keyboard focus.
- New vault requests appear in the owner’s chat, not the Browser pane. Listing or reading items no longer surfaces pending approvals.

- Ask the main agent to open a Kernel browser from the first message, even when the project still uses local Chromium. Only the owner can enable Kernel or attach vaults.

- When Chromium is missing, the Browser pane offers cloud and local setup as equal choices. Connecting to Kernel opens the project settings directly.

- Everyone who may message a session (Participant and above) can use its browser, not only the owner of a session shared with nobody.
- The page streams faster: frames are sent as they are drawn, up to 30 a second, and neither a slow connection nor a busy page holds up the next one. Scrolling no longer waits for each step's round trip. Frames cross as raw bytes, smaller while the page moves and sharp once it is still.
- You and Pi use the browser at the same time: clicking, typing, scrolling or opening a tool no longer pauses Pi. **Pause Pi** replaces **Take over** for when you want it out.

### Fixed

- 1Password access requests now appear in chat for the owner. Open the request through your default browser or copy the native link when the desktop app blocks it.

- On a touch screen a swipe scrolls the page and a pinch zooms, instead of both selecting text. A tap clicks; holding, then dragging presses the mouse button.

## [0.1.0]

### Added

- A Chromium pane that fits the available space, with fixed desktop, tablet, mobile and custom viewports.
- Conversation tabs, project profiles and project-wide human takeover.
- Element and region comments with screenshot attachments and DOM context.
- Agent browser tools, page JavaScript evaluation, diagnostics and working-folder file transfers.
