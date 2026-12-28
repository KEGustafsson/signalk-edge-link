/** The message of the last save, for the next panel. */
export const lastSave = { message: null as string | null };

const START_PAGE = "#/dashboard";

let panelAddress: string | null = null;
let mustReopen = false;
let wayBack: string | null = null;

/**
 * Signal K reads the options of its plugins when it opens its page with their settings, and the
 * switches there store all that it has read. So after a save it has to open that page again. This
 * leaves the page, and the panel comes back when it is closed with it.
 */
export function reopenSettings(): void {
  // Without a panel, the next one does it. Until then the switches are not on the screen.
  mustReopen = panelAddress === null;
  if (mustReopen) return;
  wayBack = panelAddress;
  window.location.replace(START_PAGE);
}

/** True when Signal K has to open its page again first. The panel is closed with it then. */
export function openPanel(): boolean {
  // The address stays when the user chooses another plugin in the list there.
  panelAddress = window.location.hash.replace(/\/[^/]*$/, "/signalk-edge-link");
  if (!mustReopen) return false;
  reopenSettings();
  return true;
}

export function closePanel(): void {
  if (wayBack && window.location.hash === START_PAGE) window.location.replace(wayBack);
  panelAddress = wayBack = null;
}
