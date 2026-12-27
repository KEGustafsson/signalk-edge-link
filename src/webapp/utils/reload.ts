/** What the settings page says after it has loaded again. */
export interface Notice {
  message: string;
  tokenNote: string | null;
}

const KEY = "signalkEdgeLinkNotice";

/** Loads the page again. It tells the notice after that. */
export function reloadWith(notice: Notice): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(notice));
  } catch {
    // The browser blocks the storage: the page loads again without the notice.
  }
  window.location.reload();
}

/**
 * The notice from before the page has loaded. Reading leaves it there, because React can render a
 * page and throw that away before it renders the one that is shown.
 */
export function readNotice(): Notice | null {
  try {
    const notice = sessionStorage.getItem(KEY);
    return notice === null ? null : (JSON.parse(notice) as Notice);
  } catch {
    return null;
  }
}

/** The notice was shown. */
export function forgetNotice(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Blocked, so there is none.
  }
}
