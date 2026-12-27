import type { Settings } from "../components/PluginConfigurationPanel";

/** What a save has led to. The settings say it when they are opened the next time. */
export interface Notice {
  type: "success" | "error";
  message: string;
  tokenNote: string | null;
  /** The panel that Signal K opens after a save goes on with these, as if it had stayed on screen. */
  settings: Settings | null;
}

/** The browser itself waits minutes for a server that is gone. */
const WAIT_FOR_SAVE_MS = 5_000;
const WAIT_FOR_SIGNALK_MS = 3_000;
const KEEP_SETTINGS_MS = 5_000;
/** The start page of Signal K. */
const ANOTHER_PAGE = "#/dashboard";

// A save goes on when the user leaves its panel, and the next panel has to know of it.
let lastSave: Promise<unknown> | null = null;
let notice: Notice | null = null;
let wayBack: string | null = null;

export function trackSave(save: Promise<void>): void {
  lastSave = Promise.all([lastSave, save]);
}

/** Waits for a save that is under way, but not for ever. Null when there was none. */
export function lastSaveHasEnded(): Promise<boolean | null> {
  if (!lastSave) return Promise.resolve(null);
  const limit = new Promise<boolean>((resolve) => setTimeout(resolve, WAIT_FOR_SAVE_MS, false));
  return Promise.race([lastSave.then(() => true), limit]);
}

export function tellLater(result: Notice): void {
  notice = result;
  // Later, somebody else can have changed them.
  setTimeout(() => {
    result.settings = null;
  }, KEEP_SETTINGS_MS);
}

export function readNotice(): Notice | null {
  return notice;
}

export function forgetNotice(): void {
  notice = null;
}

/**
 * Signal K reads the options of its plugins when it opens its page with their settings, and the
 * switches there store all that it has read. So after a save it has to open that page again. This
 * leaves the page, and the panel comes back when it is closed with it. The promise ends after 3
 * seconds. The panel is gone by then, unless Signal K stays on its page.
 */
export function reopenSettings(): Promise<void> {
  lastSave = null;
  wayBack = window.location.hash;
  window.location.replace(ANOTHER_PAGE);
  return new Promise((resolve) => setTimeout(resolve, WAIT_FOR_SIGNALK_MS));
}

export function comeBack(): void {
  // The user can have chosen another page meanwhile.
  if (wayBack && window.location.hash === ANOTHER_PAGE) window.location.replace(wayBack);
  wayBack = null;
}
