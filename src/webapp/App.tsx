import React, { useState, useEffect, useCallback, useRef } from "react";
import { ConnectionInfo } from "./types";
import { ADMIN_CONFIG_URL, API_BASE } from "./utils";
import { useConnections } from "./hooks/useConnections";
import { useRoute } from "./hooks/useRoute";
import { useApi, ApiError } from "./hooks/useApi";
import { AppHeader } from "./components/AppHeader";
import { ConnectionsHome } from "./components/ConnectionsHome";
import { ConnectionView } from "./components/ConnectionView";
import { Notification } from "./components/Notification";
import { ConfigFileEditorCard } from "./components/cards/ConfigFileEditorCard";
import { getTokenHelpText, MANAGEMENT_TOKEN_ERROR_MESSAGE } from "./utils/apiFetch";
import { TokenPrompt } from "./components/TokenPrompt";
import { SetupPage } from "./setup/SetupPage";
import { onAuthRequired } from "./utils/authToken";

interface NotificationState {
  message: string;
  type: string;
}

export function App() {
  // Bumped after a token is entered: remounting the dashboard re-runs every
  // initial fetch with the new token instead of retrying each call site.
  const [authEpoch, setAuthEpoch] = useState(0);
  // The server's reason for the 401/403, or null while no prompt is needed.
  // A 403 fail-closed lockout names the server setting to change, which a
  // browser token cannot fix, so that text must reach the prompt.
  const [authRequired, setAuthRequired] = useState<string | null>(null);

  useEffect(() => onAuthRequired((message) => setAuthRequired(message)), []);

  return (
    <>
      <AppHeader />
      <main className="page">
        {authRequired !== null && (
          <TokenPrompt
            message={authPromptMessage(authRequired)}
            onTokenSaved={() => {
              setAuthRequired(null);
              setAuthEpoch((n) => n + 1);
            }}
          />
        )}
        <Dashboard key={authEpoch} />
      </main>
    </>
  );
}

const GENERIC_AUTH_PROMPT = "The management API rejected this browser's request (401/403).";

/** The generic text plus the server's own explanation when it gave one. */
function authPromptMessage(serverMessage: string): string {
  const detail = serverMessage.trim();
  return detail && detail !== MANAGEMENT_TOKEN_ERROR_MESSAGE
    ? `${GENERIC_AUTH_PROMPT} ${detail}`
    : GENERIC_AUTH_PROMPT;
}

function Dashboard() {
  const { connections, loaded, unreachable, refetch } = useConnections();
  const [route, navigate] = useRoute();
  const [pluginConfig, setPluginConfig] = useState<Record<string, unknown> | null>(null);
  const [pluginSchema, setPluginSchema] = useState<Record<string, unknown> | null>(null);
  const [notification, setNotification] = useState<NotificationState | null>(null);
  const { request, authMessage } = useApi();

  const notify = useCallback((message: string, type: string) => {
    setNotification({ message, type });
  }, []);

  useEffect(() => {
    const load = async () => {
      try {
        const [cfgRes, schemaRes] = await Promise.all([
          request(`${API_BASE}/plugin-config`),
          request(`${API_BASE}/plugin-schema`)
        ]);

        if (!cfgRes.ok) return;
        const cfgData = await cfgRes.json();
        const cfg =
          cfgData?.configuration &&
          typeof cfgData.configuration === "object" &&
          !Array.isArray(cfgData.configuration)
            ? cfgData.configuration
            : {};
        setPluginConfig(cfg);

        if (schemaRes.ok) {
          const schemaData = await schemaRes.json();
          if (schemaData?.schema && typeof schemaData.schema === "object") {
            setPluginSchema(schemaData.schema);
          }
        }
      } catch (err: unknown) {
        const e = err as ApiError;
        if (!e.isUnauthorized) return;
        notify(authMessage("loading plugin config"), "warning");
      }
    };
    load();
  }, [request, authMessage, notify]);

  const active =
    route.connectionId !== null
      ? connections.find((c) => c.id === route.connectionId)
      : connections.length === 1
        ? connections[0]
        : undefined;
  // The connection on screen when the server stops listing it, as it does while
  // the plugin restarts. It stays, with a notice: replacing it would drop its
  // unsaved edits, or show another connection's settings under its address.
  // Leaving its address, or its page by "All connections", lets go of it.
  const [lastShown, setLastShown] = useState<{ info: ConnectionInfo; at: string | null } | null>(
    null
  );
  if (active && (active !== lastShown?.info || route.connectionId !== lastShown.at)) {
    setLastShown({ info: active, at: route.connectionId });
  }
  const stays =
    lastShown !== null &&
    (route.connectionId === lastShown.info.id ||
      (route.connectionId === null && lastShown.at === null && connections.length === 0));
  if (!active && lastShown && !stays) setLastShown(null);
  const missing = !active && stays;
  const shown = active ?? (missing ? lastShown.info : null);

  const shownName = route.setup ? "Set up" : shown ? shown.name || shown.id : null;
  useEffect(() => {
    document.title = shownName ? `${shownName} – Edge Link` : "Edge Link";
  }, [shownName]);

  // After a link was followed, keyboard and screen reader users continue at the
  // new page's heading and not at the top of the document.
  const routeKey = route.setup ?? route.connectionId;
  const previousKey = useRef(routeKey);
  useEffect(() => {
    if (previousKey.current === routeKey) return;
    previousKey.current = routeKey;
    document.querySelector<HTMLElement>("main h2")?.focus();
  }, [routeKey]);

  return (
    <>
      {notification && (
        <Notification
          message={notification.message}
          type={notification.type}
          onDismiss={() => setNotification(null)}
        />
      )}

      {unreachable && !shown && (
        <div className="notice" data-level="attention" role="alert">
          <strong>This page cannot reach the Signal K server.</strong> What you see below is from
          the last successful update.
        </div>
      )}

      {route.setup ? (
        <SetupPage
          key={route.setup}
          step={route.setup}
          onDone={() => {
            refetch();
            navigate({ connectionId: null, tab: "overview" });
          }}
        />
      ) : shown ? (
        // The key remounts the view on every connection switch. Without it the
        // settings of the previous connection stay on screen when the new
        // one's fail to load, and Save would write them to the new connection.
        <ConnectionView
          key={shown.id}
          connection={shown}
          connectionIndex={Math.max(connections.indexOf(shown), 0)}
          hasSiblings={connections.length > 1}
          missing={missing}
          onLeave={() => setLastShown(null)}
          tab={route.tab}
          onTab={(tab) => navigate({ connectionId: shown.id, tab })}
          onNotify={notify}
          onMetricsUnavailable={refetch}
          pluginConfig={pluginConfig}
          pluginSchema={pluginSchema}
          onPluginConfigSaved={setPluginConfig}
        />
      ) : connections.length > 0 ? (
        <>
          {route.connectionId !== null && (
            <div className="notice" data-level="attention" role="alert">
              There is no connection with this address any more. These are the ones that exist.
            </div>
          )}
          <ConnectionsHome connections={connections} />
        </>
      ) : !loaded ? (
        <p>Loading connections…</p>
      ) : (
        // `[]` means that the plugin runs no connection: none is set up, or the
        // whole configuration was refused.
        <section className="empty-state">
          <h2 className="page-title" tabIndex={-1}>
            No connection is running yet
          </h2>
          <p>
            A connection sends this boat&apos;s data to another Signal K server, or receives data
            from one.
          </p>
          <a className="btn btn-primary" href="#/setup">
            Set up a connection
          </a>
          <p className="page-intro">
            If you already set one up, the plugin is switched off, or its settings contain a
            mistake. <a href={ADMIN_CONFIG_URL}>Its settings page</a> and the Signal K server log
            say which one.
          </p>
          <details className="disclosure">
            <summary>Edit the whole plugin configuration as JSON</summary>
            <ConfigFileEditorCard
              pluginConfig={pluginConfig}
              pluginSchema={pluginSchema}
              activeConnectionIndex={0}
              totalConnections={1}
              tokenHelpText={getTokenHelpText()}
              onNotify={notify}
              onConfigSaved={setPluginConfig}
            />
          </details>
        </section>
      )}

      {!route.setup && connections.length > 0 && (
        <p className="panel-note">
          <a href="#/setup">Set up another connection, or show a pairing code</a>
        </p>
      )}
    </>
  );
}
