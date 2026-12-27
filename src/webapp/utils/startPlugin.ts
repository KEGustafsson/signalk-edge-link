import { API_BASE } from "../utils";

/** Signal K's own route for the options of the plugin: its settings and the switch "Enabled". */
const OPTIONS_URL = `${API_BASE}/config`;

/**
 * Write the stored options back, with the plugin on if nobody has used the switch yet. A plugin
 * that was switched off stays off. It is written back all the same: Signal K 2.28 and later then
 * tells its settings page to read the options again. Otherwise the switch, which saves all that the
 * page holds, would bring back the settings from before the save.
 */
async function writeOptionsBack(): Promise<boolean> {
  const stored = await fetch(OPTIONS_URL);
  // The text of an error must not become the options.
  if (!stored.ok) return false;
  const options = (await stored.json()) as { enabled?: boolean };
  const enabled = options.enabled ?? true;
  const res = await fetch(OPTIONS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...options, enabled })
  });
  return res.ok && enabled;
}

/**
 * For a save while the plugin is not running. The first save after the install starts the plugin,
 * as a save in Signal K's own form does. `message` tells what follows the save.
 */
export async function startAfterFirstSave(): Promise<{ started: boolean; message: string }> {
  const started = await writeOptionsBack().catch(() => false);
  return {
    started,
    message: started
      ? "Configuration saved. The plugin starts now."
      : "Configuration saved, but the plugin is not running. To use it, load its settings page again and turn on “Enabled”."
  };
}
