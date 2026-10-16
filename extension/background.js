// Clicking the toolbar icon opens the side panel. This worker does not
// read tabs, inject scripts, or watch navigation.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
