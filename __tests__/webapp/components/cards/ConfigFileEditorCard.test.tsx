/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfigFileEditorCard } from "../../../../src/webapp/components/cards/ConfigFileEditorCard";

const configuration = { connections: [{ name: "Boats", serverType: "server", udpPort: 4446 }] };
const answer = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

test.each([
  [false, "Configuration saved. The plugin starts now."],
  [true, "Configuration saved. Plugin restarting..."]
])("tells what follows a save (restarting: %s)", async (restarting, message) => {
  const fetchMock = jest.fn((url: string) =>
    Promise.resolve(
      answer(
        url.endsWith("/plugin-config")
          ? { success: true, restarting, message: "Configuration saved. Plugin restarting..." }
          : { configuration }
      )
    )
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  const notify = jest.fn();
  render(
    <ConfigFileEditorCard
      pluginConfig={configuration}
      pluginSchema={null}
      activeConnectionIndex={0}
      totalConnections={1}
      tokenHelpText=""
      onNotify={notify}
      onConfigSaved={jest.fn()}
    />
  );
  fireEvent.click(screen.getByText("Save Full Plugin Config"));
  await waitFor(() => expect(notify).toHaveBeenCalledWith(message, "success"));
  // The options of Signal K are only touched while the plugin is not running.
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith("signalk-edge-link/config"))).toBe(
    !restarting
  );
});
