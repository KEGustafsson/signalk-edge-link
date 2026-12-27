/** What a save has led to. The settings page says it after it has loaded again. */
export interface Notice {
  type: "success" | "error";
  message: string;
  tokenNote: string | null;
}

const KEY = "signalkEdgeLinkNotice";

function replaceState(state: object): void {
  try {
    window.history.replaceState(state, "");
  } catch {
    // Browsers refuse it when it happens too often. The notice is lost then, or shown once more.
  }
}

/** The browser itself waits minutes for a server that is gone. */
const WAIT_FOR_SAVE_MS = 5_000;

// A save goes on when the user leaves its panel, and the next panel has to know of it.
let lastSave: Promise<unknown> | null = null;
let lastResult: Notice | null = null;

export function trackSave(save: Promise<void>): void {
  lastSave = Promise.all([lastSave, save]);
}

/** Waits for a save that is under way, but not for ever. Null when no save was tried. */
export function lastSaveHasEnded(): Promise<boolean | null> {
  if (!lastSave) return Promise.resolve(null);
  const limit = new Promise<boolean>((resolve) => setTimeout(resolve, WAIT_FOR_SAVE_MS, false));
  return Promise.race([lastSave.then(() => true), limit]);
}

/** For the next load of the page: at once, or when the user opens the settings again. */
export function tellLater(notice: Notice): void {
  lastResult = notice;
}

/**
 * Loads the page again. The notice waits in the history entry of the page: that stays through a
 * reload, also in a browser that blocks its storage.
 */
export function reloadPage(): void {
  if (lastResult) replaceState({ ...window.history.state, [KEY]: lastResult });
  window.location.reload();
}

/**
 * The notice from before the page has loaded. Reading leaves it there, because React can render a
 * page and throw that away before it renders the one that is shown.
 */
export function readNotice(): Notice | null {
  const { type, message, tokenNote } = window.history.state?.[KEY] ?? {};
  // Every script of the page can write there, and React cannot show an object.
  const isNotice =
    (type === "success" || type === "error") &&
    typeof message === "string" &&
    (tokenNote === null || typeof tokenNote === "string");
  return isNotice ? { type, message, tokenNote } : null;
}

export function forgetNotice(): void {
  if (!readNotice()) return;
  const { [KEY]: _shown, ...state } = window.history.state;
  replaceState(state);
}
