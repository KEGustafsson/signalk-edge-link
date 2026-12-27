/** What a save has led to, for the panel that shows the settings after it. */
export interface Saved {
  message: string;
  tokenNote: string | null;
  /** The new token, if the server asks for it from now on. The page may not have it. */
  token?: string;
}

/** The start page of Signal K. */
const ANOTHER_PAGE = "#/dashboard";

let isPanelOpen = false;
let mustReopen = false;
let saved: Saved | null = null;
let wayBack: string | null = null;

/**
 * Signal K reads the options of its plugins when it opens its page with their settings, and the
 * switches there store all that it has read. So after a save it has to open that page again. This
 * leaves the page, and the panel comes back when it is closed with it.
 */
function reopenSettings(): void {
  mustReopen = false;
  // The address stays when the user chooses another plugin in the list there.
  wayBack = window.location.hash.replace(/\/[^/]*$/, "/signalk-edge-link");
  window.location.replace(ANOTHER_PAGE);
}

export function afterSave(result: Saved): void {
  saved = result;
  mustReopen = true;
  if (isPanelOpen) {
    reopenSettings();
  } else {
    // The next panel does it, and uses the token of the page as in every visit.
    saved.token = undefined;
  }
}

/** True when Signal K has to open its page again first. The panel is closed with it then. */
export function openPanel(): boolean {
  isPanelOpen = true;
  if (!mustReopen) return false;
  reopenSettings();
  return true;
}

export function closePanel(): void {
  isPanelOpen = false;
  // The user can have chosen another page meanwhile.
  if (wayBack && window.location.hash === ANOTHER_PAGE) window.location.replace(wayBack);
  wayBack = null;
}

export function takeSaved(): Saved | null {
  const result = saved;
  saved = null;
  return result;
}
