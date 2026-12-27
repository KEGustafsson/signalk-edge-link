/** What a save has led to, for the panel that Signal K opens right after it. */
export interface Saved {
  message: string;
  tokenNote: string | null;
  configuration: Record<string, any>;
}

/** The start page of Signal K. */
const ANOTHER_PAGE = "#/dashboard";

let isPanelOpen = false;
let mustReopen = false;
let saved: Saved | null = null;
let savedAt = 0;
let wayBack: string | null = null;

/**
 * Signal K reads the options of its plugins when it opens its page with their settings, and the
 * switches there store all that it has read. So after a save it has to open that page again. This
 * leaves the page, and the panel comes back when it is closed with it.
 */
function reopenSettings(result: Saved | null): void {
  mustReopen = false;
  saved = result;
  savedAt = performance.now();
  // The address stays when the user chooses another plugin in the list there.
  wayBack ??= window.location.hash.replace(/\/[^/]*$/, "/signalk-edge-link");
  window.location.replace(ANOTHER_PAGE);
}

export function afterSave(result: Saved, isSenderOpen: boolean): void {
  // A panel that was opened meanwhile asks the server, because it can have newer settings.
  if (isPanelOpen) reopenSettings(isSenderOpen ? result : null);
  // The next panel does it.
  else mustReopen = true;
}

/** True when Signal K has to open its page again first. The panel is closed with it then. */
export function openPanel(): boolean {
  isPanelOpen = true;
  if (!mustReopen) return false;
  reopenSettings(null);
  return true;
}

export function closePanel(): void {
  isPanelOpen = false;
  if (wayBack && window.location.hash === ANOTHER_PAGE) window.location.replace(wayBack);
  // The result is only for the panel that comes back.
  else saved = null;
  wayBack = null;
}

/** Null after 5 seconds, because somebody can have changed the settings by then. */
export function lastSaved(): Saved | null {
  return performance.now() - savedAt < 5_000 ? saved : null;
}
