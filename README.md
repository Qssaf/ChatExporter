# ChatExporter

A high-performance Discord chat export plugin for **Vencord** and **Vesktop**, inspired by [DiscordChatExporter](https://github.com/Tyrrrz/DiscordChatExporter).

Export complete message histories from **Direct Messages (DMs)**, **Group DMs**, **Server Channels**, and **Forum / Media Channels** directly from Discord's right-click context menu.

---

## Features

* **Parallel History Fetching:** Discord pages history 100 messages at a time and each page's cursor comes from the one before, so a single cursor is capped at one page per round trip (~1 s on a big channel). ChatExporter cuts the channel's snowflake range into chains with their own cursors and keeps several requests in flight, while still writing messages in exact order. A page that runs past its chain's end continues the next chain instead of being thrown away, and memory stays bounded however big the channel is (see `fetchEngine.ts`).
* **Adaptive Pacing:** Requests are spaced to a rate that drops on every 429 and creeps back up while answers keep coming, so exports settle just under Discord's limit instead of bouncing off it. A Cloudflare 429 (an HTML page instead of JSON, the step before an IP ban) stops the export with an explanation.
* **Forum and Media Channel Exports:** Full support for Discord Forum channels and Media galleries. Exports active and archived posts with an interactive catalog index.
* **Disk-Buffered Streaming:** Batches writes in 20,000-message blocks directly to disk via native File System Access streams, keeping RAM usage capped at ~15MB regardless of channel size.
* **Multiple Export Formats:**
  * **HTML (Dark Theme):** Styled to look and feel like Discord with avatars, embeds, attachments, and timestamps.
  * **HTML (Light Theme):** Discord light mode styling.
  * **HTML (Multi-File ZIP Bundle):** Packages an interactive catalog `index.html` with separate post pages inside a `.zip` archive.
  * **JSON:** Full structured message objects with all metadata.
  * **CSV:** Spreadsheet-compatible format with timestamps, authors, reactions, and attachments.
  * **Plain Text (.txt):** Clean, chronological text transcripts.
* **Floating Export Manager Dock:** Real-time floating status card in the bottom-right corner showing active downloads, live speed, progress percentage, ETA, and a 1-click cancel button.
* **Instant Cancellation:** Uses native `AbortController` to immediately terminate network sockets on cancel without saving corrupt files.
* **Discord-Style Message Grouping:** Consecutive messages sent by the same user within 7 minutes are grouped together with a single avatar/header.
* **Rich Message Elements:** Renders markdown, replied-to message previews, reactions with count badges, custom emojis, stickers, and playable media.
* **Advanced Filtering:** Filter by date range (**After** / **Before**) and set custom message limits.
* **Hyper-Speed Mode (opt-in):** Up to 12 requests in flight, aimed just under Discord's limit. See [Speed](#speed) for measured numbers and the account risk.
* **Client-Native:** Runs directly in your client without needing third-party token scrapers or external binaries.

---

## Installation

### Method 1: Installing in Vesktop

1. **Clone Vencord:**
   ```bash
   git clone https://github.com/Vendicated/Vencord.git
   cd Vencord
   pnpm install
   ```

2. **Add ChatExporter to `userplugins`:**
   ```bash
   mkdir -p src/userplugins/chatExporter
   ```
   Copy `index.tsx`, `fetchEngine.ts` and `styles.css` into `src/userplugins/chatExporter/`.

   *(Or clone this repository directly into `src/userplugins`)*:
   ```bash
   git clone https://github.com/Qssaf/ChatExporter.git src/userplugins/chatExporter
   ```

3. **Build Vencord:**
   ```bash
   pnpm build
   ```

4. **Copy Built Files to Vesktop:**
   ```bash
   # For Linux
   cp -fv dist/* ~/.config/vesktop/sessionData/vencordFiles/
   ```
   Vesktop loads the `vencordDesktop*.js` files from that folder.

5. **Restart Vesktop** (`Ctrl+R` or relaunch the app).

---

### Method 2: Installing in Standard Vencord (Discord Desktop)

1. Clone Vencord and install dependencies:
   ```bash
   git clone https://github.com/Vendicated/Vencord.git
   cd Vencord
   pnpm install
   ```

2. Clone this plugin into `src/userplugins`:
   ```bash
   git clone https://github.com/Qssaf/ChatExporter.git src/userplugins/chatExporter
   ```

3. Build and inject into Discord:
   ```bash
   pnpm build
   pnpm inject
   ```

4. Restart Discord.

---

## How to Use

1. Open Discord / Vesktop.
2. Ensure the plugin is enabled in **User Settings -> Plugins -> Search "ChatExporter"** (it is enabled by default).
3. **Right-click** any DM, Group Chat, or Server Channel in your sidebar.
4. Click **Export Chat**.
5. Select your desired format, date filters, or limits in the dialog and click **Export**.
6. Your browser / client will download the generated export file.

---

## Export Options

| Option | Description |
|---|---|
| **Export Format** | Choose between `HTML (Dark)`, `HTML (Light)`, `JSON`, `CSV`, or `Plain Text`. |
| **After (From Date)** | Only export messages sent *after* this timestamp. |
| **Before (To Date)** | Only export messages sent *before* this timestamp. |
| **Message Limit** | Maximum number of messages to fetch (leave blank for all messages). |
| **Include Bot Messages** | Toggle whether bot messages are included in the export. |
| **Hyper-Speed Mode** | Off by default. Up to 12 requests in flight at an adaptive rate (starts at 6/s, at most 10/s); off is 3 in flight at 2/s. |

---

## Speed

Measured live in Vesktop on Dec 20, 2026, on a 3.5-million-message server channel, exporting to HTML (rendering included):

| | Messages | Time | Average | Requests | 429s |
|---|---|---|---|---|---|
| Sequential (previous version) | 4,493 | 40.6 s | 111 msg/s | 45 | 0 |
| Parallel, Hyper-Speed, 1 day | 4,493 (identical IDs) | 11.5 s | 391 msg/s | 53 | 0 |
| Parallel, Hyper-Speed, 10 days | 51,156 | 107.0 s | **478 msg/s** | 549 (ideal 512) | 10 (shared) |

The ceiling is Discord's, not the client's: one channel's message history allowed about 5 pages (500 messages) per second sustained in these runs. A probe that pushed 12 requests at a time past that got a stream of `shared` 429s and then a Cloudflare 429, so the pacer aims under the limit instead. The 1,000 msg/s this version was meant to reach is not possible on one channel without running into that.

A forum export reads many posts, each its own channel with its own limit. A post that fits in one page costs one request (measured: 15 posts, 15 requests). The whole forum shares one pacer, capped at 15 requests per second with Hyper-Speed and 3 without; forum speed with Hyper-Speed hasn't been measured.

Paging through history this fast is what Discord's anti-spam watches for, so Hyper-Speed can get an account flagged. It is off by default.

Run the engine's tests (a simulated channel with Discord's paging and 429 behaviour) with:

```bash
bun test fetchEngine.test.ts
```

---

## License

Licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).
