# Settings

Open **Settings** at the bottom of the Classic sidebar, or choose **Settings** at the bottom of **Cosmic Constants** in Cosmos. On a phone, choose a category from the list. Use **← Settings** to return to the list even when you arrived through **Connect Agent**. On desktop, categories remain visible beside the settings page.

## Agents in Cosmos

Hover over a planet and choose **Upgrade Agent** in its preview header to update just that Agent. With a keyboard on desktop, focus the planet label and press Enter to open the preview. On touchscreens, use **Cosmic Constants → Agent settings** to select and upgrade an individual Agent. The conversation drawer and quick composer have no upgrade controls. For several Agents, open **Cosmic Constants** and use the **Upgrade** control in its header. The confirmation lists the Agents that can be upgraded. The batch updates them one at a time because several instances can share one installation. Offline Agents, Agents with active sessions, and those that require a manual or container image update are skipped. The result distinguishes upgrades, Agents already up to date, failures, and skipped Agents. This entry currently requires a compatible Server and an npm-installed Agent running as a Linux systemd user service. For older Agents or other platforms, use Classic or the original installation method.

Agent and Session settings use the target planet’s palette, including menus and file pickers. Changing the selected Agent in LLM settings changes both the palette and the configuration you are editing.

## Daily Intelligence

In **Cosmic Web → Daily Intelligence → Settings**, choose an online Agent with intelligence support, a language, a time zone and what you want to follow. Generate an edition manually, or opt into daily generation (08:00 by default). Optionally add weekly (Monday) and monthly (first day) editions. Each edition uses your Agent's model quota for a draft and a separate review. Opening an archive or a notification does not generate an edition.

- The server starts generation at the selected local time, even with no browser open. If the Agent is offline it waits for that Agent on the same local day. Empty periods are skipped. A failed or interrupted attempt is not automatically repeated; retrying may incur a charge. An unreviewed digest contains only feed excerpts, not forecasts.
- Daily, weekly and monthly editions cover the last 24 hours, 7 and 30 days. They sample subscribed public events, not private RSS. The raw feed normally lasts 14 days; monthly coverage also uses previous daily snapshots, so it can be partial. Expand citations for the saved evidence. Dashed links on the star map indicate hypotheses, not causation.
- Follow up to 12 outlooks. Later daily editions can record supporting or contrary evidence and signal a change. The original prediction stays intact. Archives last 30, 60 or 90 days; followed judgments and updates remain until removed. Changing Agent, project, summary or focus starts a new analysis context. Older issues stay readable but their judgments are no longer sent for review.
- Only the selected project name and the summary you provide are shared as project context. No project instructions, files or session history are read for analysis. Unlink it in settings to stop future sharing. Do not enter secrets.
- Unread issues appear in Cosmos signals. Desktop notifications require notification settings, browser permission and an open app. They omit headlines. The first open client to claim an issue can notify; opening the issue syncs its read status.

## General

- **Theme** — Light / Dark
- **Language** — 中文 / English (UI re-renders immediately)
- **Waiting animation** — what plays under the conversation while a turn runs: Random (default; one of the animations, picked for each turn), Basketball, Dragon Ball, Running cat, or Off (three dots). Basketball and Dragon Ball are scenes drawn straight onto the page: the scene appears as soon as the wait starts, with no caption. Basketball cycles through five plays: a step-back three, a pull-up jumper, a corner three, a layup and a deep three. All five plays use hand-drawn silhouettes with an orange ball and rim. The fourth follows the pass, drive and contested finish from above the basket. The score at the top left accumulates throughout the wait. The animation takes up at most five lines of chat text. The stage fills the conversation width. In a narrow conversation the scene scales down to fit; with more room, the characters stay centred at the same size and the court or ground extends to both edges. When the system asks for reduced motion, Basketball and Dragon Ball show their key moments one at a time, fading from one to the next, and the cat stays in place, walking, panting and napping. Remote Desktop and many virtual machines turn Windows animation effects off, which browsers report as reduced motion; for the full animations turn them back on (Windows 11: Settings → Accessibility → Visual effects → Animation effects; Windows 10: Settings → Ease of Access → Display → Show animations in Windows). If the connection drops, those two scenes stop and turn grey; the cat keeps moving in the status colour. Saved in this browser.
- **Office preview mode** — how Office docs (doc/docx/xls/xlsx/ppt/pptx) preview:
  - **Local render** — built-in viewer, no network
  - **Office Online** — Microsoft's online viewer; requires the Agent file URL to be reachable from the public Internet

### Custom shortcuts and quick sends

**General → Custom shortcuts** controls personal key bindings and the **Show quick sends** toggle. Quick-send buttons start hidden; new users receive simple `Alt + key` defaults and can replace or clear any binding. Key bindings sync across devices on sign-in and when the page regains focus.

Create up to five presets under **Agent settings → Quick send**. Each preset stores its name, model, effort and maximum output tokens in that Agent instance's `config.json`. Blank effort uses the runtime default. Blank maximum output tokens uses the selected model's resolved output limit, not the Session's previous model budget; enter a positive integer to use a smaller budget. The request is always capped to the actual model's output limit, including fallback retries. Each Agent has its own model catalog and presets.

When enabled, native Yeaft Session Composers add a small mode selector beside the ordinary send button. Open it to send the current draft, attachments and quote with one preset, or use that preset's shortcut directly. Session defaults and ordinary Enter sending are unchanged. CLI Chat does not show this selector.

Defaults: terminal `Alt/Option+T`, files `Alt/Option+O`, Git workbench `Alt/Option+G`, new Session `Alt/Option+N`, close an open workbench `Alt/Option+Shift+W`, and quick-send slots `Alt/Option+1…5`. Known browser/application conflicts such as `Ctrl+T` and `Ctrl+F` are rejected; operating systems and extensions may reserve additional combinations. Global actions stay available while the message Composer is focused, and avoid editors, terminals, dialogs and other text fields. Quick-send bindings only operate in the Composer and ignore IME composition and key repeat.

**Session history.** In Classic and Galaxy, `Alt/Option+W` goes back and `Alt/Option+E` goes forward. Both can be changed or cleared in keyboard shortcut settings. The last five selections (including the current one) are kept in this tab until reload. After reload, Back and Forward start fresh; the first selection can include the Session already visible as its starting point. Your bindings persist in your account. On macOS, if `Option+E` is an accent key, it only navigates outside text fields, editors, and dialogs. Back/Forward skips unavailable Sessions, and selecting a different Session after Back drops the forward path. Neither shortcut can dismiss the Boss key’s Loading screen.

**Boss key (`Alt/Option+Q`).** In **General → Keyboard shortcuts**, choose one existing Session per Agent. The settings list shows only Agents with message activity in a visible Session in the last five days; it does not delete or disable saved targets for other Agents. Expand **Manage saved targets** to reorder or clear an inactive target. For existing native history to count immediately, the Agent also needs to run the new version and sync; older connected Agents can still qualify after a new conversation turn. Targets are tried from top to bottom; use ↑ and ↓ to change priority. An offline Agent or a missing Session is skipped. If no target can open, the current conversation is hidden and the page shows Loading until you explicitly pick a Session from the list. Repeating the shortcut or reconnecting does not dismiss Loading. The binding and targets sync across devices for the signed-in user; this is a Web-page shortcut, not an operating-system hotkey.

### Sidebar layout

The Session list is a single folder tree without a separate Projects / Recents split, so it scrolls as one list. On desktop, drag the sidebar's right edge to set its width (220–480px). With the edge focused, arrow keys adjust it by 16px and Shift + arrow keys by 64px; Home or a double-click restores the default 260px. When the window narrows, the sidebar gives way so the content keeps at least 480px, and returns to your width when there is room again.

The width is saved in this browser and shared by Chat and Sessions. Folder expand/collapse state and the compact shortcut row are user preferences on the Server instead, restored on other devices at sign-in or page load and refreshed when an open page regains focus. Phones use the overlay drawer, which has no width handle.

## Account

- **Username** — login name (read-only)
- **Role** — `Pro` or `Admin` (read-only)
- **Email** — if set at registration
- **Sign out** — clear token, return to login

## Security

### Agent Key
- Authenticates Agent ↔ Server WebSocket connections
- **👁** show / hide the key
- **📋** copy to clipboard
- **Reset key** — generate a new one (**will disconnect all existing Agents** until they re-connect with the new key)

### Install commands (Agent side)
Choose Linux / macOS or Windows PowerShell, copy the one-line command, and run it on the Agent machine. The installer uses `https://pkg.yeaft.com/` for the Agent package. See [Deploy an Agent](../deploy-agent.md) for details.

### Change password
- Enter current password + new password (≥6 chars) + confirm new password
- Click **Change password**

## Invite codes (Admin only)

Admins create invite codes for new users:

- **Create** — pick role (`Pro`) + expiry → click **+**
- **List** — each row shows:
  - The code string
  - Role tag
  - Status: **Available** / **Used** / **Expired**
  - User who consumed it (if used)
  - Expiry time
  - 📋 Copy (unused codes)
  - 🗑 Delete (unused codes)

Users redeem codes on the registration page.

## Port Proxy

Expose Agent-machine local services through your browser (e.g. `localhost:3000` dev server):

- **+ Add port** — Agent, host, port, optional label
- **Toggle** — enable / disable each rule
- **🌐 Open in browser** — new tab to the proxy URL
- **📋 Copy URL**

## LLM settings (Yeaft mode)

If your Agent has the Yeaft engine enabled, you also see a **Yeaft / LLM** tab:

- **Config file path** — shows the selected Agent instance's resolved `config.json` location
- **Providers list** — currently configured providers / models / protocols
- **Test connection** — pick a model and ping; confirms endpoint + auth works
- **Reload** — make the Agent re-read the config file (no Agent restart needed after edits)

Full field reference: [Yeaft Engine Config](../yeaft-config.md).

## Debug / experimental

> Admin / debug-mode only

- **Debug mode** — turn on for extra console logging
- **Experimental flags** — switches for features still in flight

## Saving

Settings **auto-save** — switch tabs or close the modal and it's persisted; no "Save" button.

> Exception: **Reset Agent Key**, **Change password** and similar sensitive operations need their respective in-tab button, not auto-save.
