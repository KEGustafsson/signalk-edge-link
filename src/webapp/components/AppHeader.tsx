import React from "react";
import { Theme, useTheme } from "../hooks/useTheme";

const THEMES: Array<[Theme, string]> = [
  ["auto", "Auto"],
  ["day", "Day"],
  ["night", "Night"]
];

export function AppHeader() {
  const [theme, setTheme] = useTheme();
  return (
    <header className="app-header">
      <div className="app-header-inner">
        <h1>
          <a href="#/">
            <svg viewBox="0 0 28 16" aria-hidden="true" className="brand-mark">
              <path d="M7 8h14" />
              <circle cx="5" cy="8" r="3.6" />
              <circle cx="23" cy="8" r="3.6" />
            </svg>
            Edge Link
          </a>
        </h1>
        <div className="theme-switch" role="radiogroup" aria-label="Screen colours">
          {THEMES.map(([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="theme"
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>
    </header>
  );
}
