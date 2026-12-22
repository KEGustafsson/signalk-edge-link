import React, { useState, useEffect, useCallback } from "react";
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

  // A connection that was renamed or removed falls back to the list, or to the
  // only connection left.
  const routed = connections.find((c) => c.id === route.connectionId);
  const active = routed ?? (connections.length === 1 ? connections[0] : undefined);

  return (
    <>
      {notification && (
        <Notification
          message={notification.message}
          type={notification.type}
          onDismiss={() => setNotification(null)}
        />
      )}

      {active ? (
        // The key remounts the view on every connection switch. Without it the
        // settings of the previous connection stay on screen when the new
        // one's fail to load, and Save would write them to the new connection.
        <ConnectionView
          key={active.id}
          connection={active}
          connectionIndex={connections.indexOf(active)}
          hasSiblings={connections.length > 1}
          tab={route.tab}
          onTab={(tab) => navigate({ connectionId: active.id, tab })}
          onNotify={notify}
          onMetricsUnavailable={refetch}
          pluginConfig={pluginConfig}
          pluginSchema={pluginSchema}
          onPluginConfigSaved={setPluginConfig}
        />
      ) : connections.length > 0 ? (
        <>
          {unreachable && (
            <div className="notice" data-level="attention" role="alert">
              <strong>This page cannot reach the Signal K server.</strong> What you see below is
              from the last successful update.
            </div>
          )}
          <ConnectionsHome connections={connections} />
        </>
      ) : !loaded ? (
        <p>Loading connections…</p>
      ) : (
        // `[]` means the plugin is running no connection: none is set up, or
        // one failed validation and aborted the start.
        <section className="empty-state">
          <h2 className="page-title">No connection is running yet</h2>
          <p>
            A connection sends this boat&apos;s data to another Signal K server, or receives data
            from one.
          </p>
          <a className="btn btn-primary" href={ADMIN_CONFIG_URL}>
            Set up a connection
          </a>
          <p className="page-intro">
            If you already set one up, its settings may contain a mistake. The plugin page and the
            Signal K server log say which one.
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
    </>
  );
}
