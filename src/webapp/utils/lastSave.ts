/** The result of the last save, until a panel has shown it with the settings. */
export const lastSave = { result: null as { message: string; tokenNote: string | null } | null };

const START_PAGE = "#/dashboard";

let isPanelOpen = false;
let mustReopen = false;
let wayBack: string | null = null;

/**
 * Signal K reads the options of its plugins when it opens its page with their settings, and the
 * switches there store all that it has read. So after a save it has to open that page again. This
 * leaves the page, and the panel comes back when it is closed with it.
 */
export function reopenSettings(): void {
  // Without a panel, the next one does it. Until then the switches are not on the screen.
  mustReopen = !isPanelOpen;
  if (mustReopen) return;
  // The address stays when the user chooses another plugin in the list there.
  wayBack ??= window.location.hash.replace(/\/[^/]*$/, "/signalk-edge-link");
  window.location.replace(START_PAGE);
}

/** True when Signal K has to open its page again first. The panel is closed with it then. */
export function openPanel(): boolean {
  isPanelOpen = true;
  if (!mustReopen) return false;
  reopenSettings();
  return true;
}

export function closePanel(hasShownSettings?: boolean): void {
  isPanelOpen = false;
  if (wayBack && window.location.hash === START_PAGE) window.location.replace(wayBack);
  else if (hasShownSettings) lastSave.result = null;
  wayBack = null;
}
