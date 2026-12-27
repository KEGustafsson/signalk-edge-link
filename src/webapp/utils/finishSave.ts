import { API_BASE } from "../utils";

/** Where a page saves the configuration. The first save after the install is only checked there. */
export const SAVE_URL = `${API_BASE}/plugin-config?firstSave=check`;

interface SaveAnswer {
  /** The configuration is valid and not stored yet. */
  firstSave?: boolean;
  /** False while the plugin is not running. */
  restarting?: boolean;
  message?: string;
}

/**
 * The rest of a save that the server has accepted. Resolves to what to tell about it.
 *
 * The first save goes through Signal K's own route for the options of a plugin, as a save in its
 * own form does: only there, the settings and the switch "Enabled" are stored together.
 */
export async function finishSave(answer: SaveAnswer, configuration: unknown): Promise<string> {
  if (answer.firstSave) {
    const res = await fetch(`${API_BASE}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, configuration })
    });
    if (!res.ok) throw new Error(`Signal K did not save the configuration (HTTP ${res.status}).`);
    return "Configuration saved. The plugin starts now.";
  }
  if (answer.restarting === false) {
    return "Configuration saved. The plugin is switched off: turn on “Enabled” on its settings page to use it.";
  }
  return answer.message || "Configuration saved. Plugin restarting...";
}
