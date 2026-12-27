/** What a save has led to. The settings say it when they are opened the next time. */
export interface Notice {
  type: "success" | "error";
  message: string;
  tokenNote: string | null;
  /** The index of the connection whose settings were open. */
  openCard: number | null;
  /** The token that the server asks for since the save, and that of the page before it. */
  newToken: { token: string; replaces: string } | null;
}

/** The browser itself waits minutes for a server that is gone. */
const WAIT_FOR_SAVE_MS = 5_000;
const WAIT_FOR_SIGNALK_MS = 3_000;
const KEEP_TOKEN_MS = 60_000;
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
  setTimeout(() => {
    result.newToken = null;
  }, KEEP_TOKEN_MS);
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
