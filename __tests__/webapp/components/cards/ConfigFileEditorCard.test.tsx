/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfigFileEditorCard } from "../../../../src/webapp/components/cards/ConfigFileEditorCard";

const configuration = { connections: [{ name: "Boats", serverType: "server", udpPort: 4446 }] };
const answer = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

test.each([
  ["the first save", { firstSave: true }, "Configuration saved. The plugin starts now.", 1],
  ["a later one", { restarting: true, message: "Restarting." }, "Restarting.", 0]
])("tells what follows %s", async (_name, reply, message, writes) => {
  const fetchMock = jest.fn((url: string) =>
    Promise.resolve(answer(url.includes("/plugin-config") ? { success: true, ...reply } : {}))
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
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("-link/config"))).toHaveLength(writes);
});
