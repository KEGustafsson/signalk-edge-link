/**
 * @jest-environment jsdom
 */

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfigFileEditorCard } from "../../../../src/webapp/components/cards/ConfigFileEditorCard";

const configuration = { connections: [{ name: "Boats", serverType: "server", udpPort: 4446 }] };
const answer = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

/** Saves in the editor. `isNew`: nothing was ever stored on this server. */
async function save(isNew: boolean, status = 200) {
  const fetchMock = jest.fn((url: string) =>
    Promise.resolve(
      url === "/plugins/signalk-edge-link/plugin-config?firstSave=check"
        ? answer({
            success: true,
            ...(isNew ? { firstSave: configuration } : { message: "Restarting." })
          })
        : { ...answer({}), ok: status === 200, status }
    )
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  const onNotify = jest.fn();
  const onConfigSaved = jest.fn();
  render(
    <ConfigFileEditorCard
      pluginConfig={configuration}
      pluginSchema={null}
      activeConnectionIndex={0}
      totalConnections={1}
      tokenHelpText=""
      onNotify={onNotify}
      onConfigSaved={onConfigSaved}
    />
  );
  fireEvent.click(screen.getByText("Save Full Plugin Config"));
  await waitFor(() => expect(onNotify).toHaveBeenCalled());
  return { onNotify, onConfigSaved, requests: fetchMock.mock.calls.length };
}

test("the first save turns the plugin on", async () => {
  const { onNotify, onConfigSaved, requests } = await save(true);
  expect(onNotify).toHaveBeenCalledWith("Configuration saved. The plugin starts now.", "success");
  expect(onConfigSaved).toHaveBeenCalledWith(configuration);
  expect(requests).toBe(2);
});

test("a later save needs nothing more", async () => {
  const { onNotify, requests } = await save(false);
  expect(onNotify).toHaveBeenCalledWith("Restarting.", "success");
  expect(requests).toBe(1);
});

test("a first save that Signal K refuses is not taken for stored", async () => {
  const { onNotify, onConfigSaved } = await save(true, 401);
  expect(onNotify).toHaveBeenCalledWith(expect.stringMatching(/did not save/), "error");
  expect(onConfigSaved).not.toHaveBeenCalled();
});
