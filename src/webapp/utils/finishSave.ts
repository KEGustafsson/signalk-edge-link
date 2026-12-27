import { API_BASE } from "../utils";

/** Where a page saves the configuration. The first save after the install is only checked there. */
export const SAVE_URL = `${API_BASE}/plugin-config?firstSave=check`;

type Settings = Record<string, unknown>;

interface SaveAnswer {
  /** The configuration as the server would store it. It is not stored yet, and has no keys. */
  firstSave?: Settings & { connections: Settings[] };
  /** False while the plugin is not running. */
  restarting?: boolean;
  message?: string;
}

/** `checked` with the keys and the token that were sent. */
function withSecrets(checked: NonNullable<SaveAnswer["firstSave"]>, sent: Settings): Settings {
  // The older layout has one connection, at the top level.
  const connections = (sent.connections as Settings[] | undefined) ?? [sent];
  return {
    ...checked,
    ...(checked.managementApiToken !== undefined && {
      managementApiToken: sent.managementApiToken
    }),
    connections: checked.connections.map((connection, index) => ({
      ...connection,
      secretKey: connections[index].secretKey
    }))
  };
}

/**
 * The rest of a save that the server has accepted. Resolves to what to tell about it.
 *
 * The first save goes through Signal K's own route for the options of a plugin, as a save in its
 * own form does: only there, the settings and the switch "Enabled" are stored together. Not with
 * apiFetch: Signal K would take the management token for a login of its own.
 */
export async function finishSave(answer: SaveAnswer, sent: Settings): Promise<string> {
  if (answer.firstSave) {
    const res = await fetch(`${API_BASE}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, configuration: withSecrets(answer.firstSave, sent) })
    });
    if (!res.ok) throw new Error(`Signal K did not save the configuration (HTTP ${res.status}).`);
    return "Configuration saved. The plugin starts now.";
  }
  if (answer.restarting === false) {
    return "Configuration saved. The plugin is switched off: turn on “Enabled” on its settings page to use it.";
  }
  return answer.message || "Configuration saved. Plugin restarting...";
}
