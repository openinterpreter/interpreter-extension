# Chrome Web Store Submission Justifications

## Single Purpose Description

Connects browser tabs to local Playwright automation scripts via Chrome DevTools Protocol, allowing users to automate and control their browser for testing and development without launching a separate Chrome instance.

## Permission Justifications

### activeTab

Required to attach the Chrome debugger or capture the active tab when the user explicitly clicks the extension icon.

### debugger

Essential for core functionality. Allows the extension to attach Chrome DevTools Protocol (CDP) to user-authorized tabs so local Interpreter Workstation workflows can inspect page structure, evaluate read/write form helpers, and automate navigation across tabs without launching a separate browser.

### scripting

Used alongside the local relay to query or highlight page element refs inside user-authorized tabs and return structured DOM feedback cleanly without injecting remote scripts.

### contextMenus

Provides right-click context menu actions on tabs and elements (such as connecting or sharing a tab with Interpreter).

### offscreen

Creates a Chromium offscreen document strictly to host `tabCapture` WebRTC/MediaStream capture pipelines when the user explicitly shares a tab region as a live WebClip in Interpreter Workstation.

### tabCapture

Opt-in permission invoked only on explicit user action to stream a live region of an authorized tab into an Interpreter Workstation side-panel interface.

### tabs

Used to list open foreground and background Chrome tabs (titles, URLs, window IDs, and tab refs), track tab lifecycle (`onRemoved`, `onActivated`, `onUpdated`), and target specific background tabs by `tab_ref` without forcing tab switches.

### windows

Used to read browser window geometry and arrange or focus windows accurately so desktop overlay regions map cleanly to Chrome viewport coordinates.

### host_permissions (<all_urls>)

Required to attach the debugger to tabs on any domain the user chooses to automate. This permission does not allow the extension to modify page content or inject scripts - it only enables CDP debugger attachment for automation. Users need this flexibility to test and automate workflows across all websites.

## Remote Code Justification

**This extension does NOT download, load, or execute any remote code.**

All extension code (JavaScript, HTML, CSS) is fully bundled within the extension package and statically reviewed.

**WebSocket Connection (localhost only):**
The extension establishes a WebSocket connection to `ws://localhost:19988` - a local server running on the user's own machine. This connection is used exclusively for **message passing** (sending and receiving JSON data), NOT code execution.

**What the WebSocket is used for:**

- Receiving CDP (Chrome DevTools Protocol) command messages in JSON format from local Playwright scripts
- Forwarding these command messages to attached browser tabs via the `chrome.debugger` API
- Sending CDP event messages back to the local Playwright scripts

**What it is NOT used for:**

- Downloading or executing JavaScript, WebAssembly, or any other executable code
- Connecting to external/remote servers (strictly localhost only)
- Loading remote configurations that modify extension behavior

This is functionally similar to Native Messaging but uses WebSockets for cross-platform compatibility with existing Playwright tooling. The WebSocket serves as a local IPC (inter-process communication) channel, not a remote code delivery mechanism.

## Data Collection & Privacy

- No data is collected or transmitted to external servers
- All browser control happens locally through Chrome DevTools Protocol
- WebSocket connection is localhost-only (ws://localhost:19988)
- Extension operates entirely on the user's machine
- No analytics, tracking, or telemetry

## Screenshots Required

Need to provide at least one screenshot showing:

- Extension icon in toolbar (gray when disconnected, green when connected)
- Extension attached to a tab with Chrome's "debugging this browser" banner visible
- Welcome page or usage demonstration
