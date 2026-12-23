// What is liquid glass here: the header (the tray's buttons in full screen),
// the board's zoom buttons, the chat and the dialogs. The game card is plain.

import { startGlass } from "./glass-page.js";

startGlass({
  lens: [
    "html:not(.is-full) .topbar",
    ".is-full .tray-tab",
    ".is-full .topbar-actions .icon-btn",
    ".zoom-controls .icon-btn",
    ".modal",
    ".chat-btn",
    ".chat-panel",
  ],
});
