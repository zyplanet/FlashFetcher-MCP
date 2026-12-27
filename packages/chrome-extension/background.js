// background.js — MV3 service worker (ES module).
//
// Deliberately does NOT hold any network connection: no fetch, no streaming,
// no polling. The SSE stream is owned by the currently open view (the side
// panel has priority; the popup does not open a second stream while the panel
// is alive) and is closed when that view goes away.
//
// Its only jobs:
//   * chrome.action.onClicked -> chrome.sidePanel.open (when the action has no popup)
//   * runtime message {type: 'open-side-panel'} from popup -> chrome.sidePanel.open
//   * onInstalled lifecycle hook (nothing to seed; panel path comes from manifest)

async function openSidePanel(windowId) {
  if (
    typeof chrome === 'undefined' ||
    !chrome.sidePanel ||
    typeof chrome.sidePanel.open !== 'function'
  ) {
    return false
  }
  try {
    let target = windowId
    if (typeof target !== 'number') {
      const win = await chrome.windows.getLastFocused()
      target = win && typeof win.id === 'number' ? win.id : undefined
    }
    if (typeof target !== 'number') return false
    await chrome.sidePanel.open({ windowId: target })
    return true
  } catch (_) {
    return false
  }
}

if (typeof chrome !== 'undefined' && chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener((tab) => {
    const windowId =
      tab && typeof tab.windowId === 'number' ? tab.windowId : undefined
    openSidePanel(windowId)
  })
}

if (
  typeof chrome !== 'undefined' &&
  chrome.runtime &&
  chrome.runtime.onMessage
) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'open-side-panel') return undefined
    const windowId =
      sender && sender.tab && typeof sender.tab.windowId === 'number'
        ? sender.tab.windowId
        : undefined
    openSidePanel(windowId).then((ok) => {
      try {
        sendResponse({ ok })
      } catch (_) {}
    })
    return true // keep the message channel open for the async reply
  })
}

if (
  typeof chrome !== 'undefined' &&
  chrome.runtime &&
  chrome.runtime.onInstalled
) {
  chrome.runtime.onInstalled.addListener(() => {
    // side_panel.default_path is declared in manifest.json; nothing else to do.
  })
}
