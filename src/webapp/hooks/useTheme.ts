import { useEffect, useState } from "react";

export type Theme = "auto" | "day" | "night";

const STORAGE_KEY = "signalkEdgeLinkTheme";

function readTheme(): Theme {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === "day" || stored === "night" ? stored : "auto";
  } catch {
    return "auto";
  }
}

/** `auto` follows the device; `day` and `night` are remembered in this browser. */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") delete root.dataset.theme;
    else root.dataset.theme = theme;
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Storage disabled: the choice lasts until the page closes.
    }
  }, [theme]);

  return [theme, setTheme];
}
