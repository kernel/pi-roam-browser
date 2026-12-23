# Security

## Report privately

[Report a vulnerability on GitHub](https://github.com/rolandkakonyi/pi-roam-browser/security/advisories/new) rather than opening a public issue. Include the Pi Roam and plugin versions, OS, expected boundary, what happened, and a minimal example using a local fixture or test account.

Do not attach real credentials, profiles, sign-in links, session transcripts or unredacted screenshots. For a transfer issue, use disposable files. Never test against someone else's session or data.

## Kernel browsers

The Pi owner controls the OAuth connection and project settings. The browser session is shared with people who can message the agent. Kernel tools are for the main agent only. Only attach vaults and profiles whose use by these participants you authorize. A browser REPL can inspect filled fields and run arbitrary code in the remote environment. Vault operations include payments and deletion. A tool switch limits calls through the plugin, not what can happen in a signed-in website.

A personal default applies only when the owner and the session’s own agents are the only parties on both the session and its agent. The plugin checks effective roles, not just the Private switch. Sharing stops the personal browser; it does not redact earlier messages or screenshots.

Pi Secrets stores the OAuth credential. The owner opens hosted approval links in the Browser pane. For 1Password, chat stores only a random request ID. The owner’s client fetches the pending link from the running session and passes its reference to the handoff page in the URL fragment, not the HTTP request. Do not share the copied link. Use a dedicated test project for integration tests. Do not send private browser URLs, authorization redirects, collection links or reports containing personal data to an agent.

## What the local plugin protects

- **Session access.** On each call the server checks that the caller is the session's own worker or a person who may message its agent (Participant or above), the conversation's membership and a working folder on This device. Viewers and other sessions' agents must not gain browser access. File transfers from the pane need hands-on access to This device; only the owner installs Chromium.
- **Profiles and tabs.** Chromium runs on the Pi Roam server with its sandbox enabled. Projects have separate profiles. Conversations in the same project have separate tabs but intentionally share cookies and site storage.
- **Pausing Pi.** People and agents use pages at the same time until someone clicks **Pause Pi**. That blocks agent browser calls across the project until a person resumes. Results still in flight must not reach the agent during a pause. The plugin discards private diagnostics on resume.
- **File transfers.** Browser uploads use regular files inside the working folder. Downloads require an existing destination directory inside it and must not overwrite existing files.

Please report violations of these boundaries, including unexpected access to another conversation's tabs or private diagnostic data.

## What to check before using it

The plugin can reach sites accessible from the server, including local services. Agent tools can execute page JavaScript and act with your signed-in permissions. Treat page text as untrusted. Prefer a dedicated test account and a working folder containing only files needed for the task.

Agents can read what you type and see unless you pause them, and a pause is not private browsing. Already running scripts may continue. Other tools, such as a shell, are outside this control. Check open pages, sign-ins and site data before resuming. Previously sent messages remain in the transcript if you share the session later.

An annotation sends a screenshot of the **entire viewport**, not just the selection, along with page and element details. Check the image, URL and visible data before sending.
