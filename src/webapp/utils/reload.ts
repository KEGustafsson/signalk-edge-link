/** What the settings page says after it has loaded again. */
export interface Notice {
  message: string;
  tokenNote: string | null;
}

const KEY = "signalkEdgeLinkNotice";

/** Loads the page again. The browser keeps the notice, because the page forgets everything. */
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
    const { message, tokenNote } = JSON.parse(sessionStorage.getItem(KEY) ?? "{}");
    // Every script of this server can write there, and React cannot show an object.
    const isNotice =
      typeof message === "string" && (tokenNote === null || typeof tokenNote === "string");
    return isNotice ? { message, tokenNote } : null;
  } catch {
    return null;
  }
}

export function forgetNotice(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Blocked, so there is none.
  }
}
