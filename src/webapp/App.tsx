import React, { useState, useEffect, useCallback } from "react";
import { ConnectionInfo, MetricsData } from "./types";
import { API_BASE } from "./utils";
import { useConnections } from "./hooks/useConnections";
import { useMetricsPolling } from "./hooks/useMetricsPolling";
import { useApi, ApiError } from "./hooks/useApi";
import { ConnectionTabs } from "./components/ConnectionTabs";
import { ServerDashboard } from "./components/ServerDashboard";
import { ClientDashboard } from "./components/ClientDashboard";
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
    <div id="app">
      <header className="header">
        <h1>SignalK Edge Link</h1>
        <p className="subtitle">Configuration and runtime monitoring</p>
      </header>

      {authRequired !== null && (
        <div className="container">
          <TokenPrompt
            message={authPromptMessage(authRequired)}
            onTokenSaved={() => {
              setAuthRequired(null);
              setAuthEpoch((n) => n + 1);
            }}
          />
        </div>
      )}

      <Dashboard key={authEpoch} />
    </div>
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
  const { connections, loaded: connectionsLoaded, refetch: refetchConnections } = useConnections();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<MetricsData | null>(null);
  const [pluginConfig, setPluginConfig] = useState<Record<string, unknown> | null>(null);
  const [pluginSchema, setPluginSchema] = useState<Record<string, unknown> | null>(null);
  const [notification, setNotification] = useState<NotificationState | null>(null);
  const { request, authMessage } = useApi();

  useEffect(() => {
    if (connections.length === 0) {
      setActiveId(null);
      return;
    }
    if (!activeId || !connections.some((c) => c.id === activeId)) {
      setActiveId(connections[0].id);
    }
  }, [connections, activeId]);

  useEffect(() => {
    setMetrics(null);
  }, [activeId]);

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

  const [metricsTick, setMetricsTick] = useState(0);
  const metricsPollStatus = useMetricsPolling(
    activeId,
    (data) => {
      setMetrics(data);
      // Drives the dashboards' v3 monitoring/congestion/bonding refresh so
      // those cards track the same 15s cadence as the metrics card.
      setMetricsTick((t) => t + 1);
    },
    (message) => {
      notify(message, "error");
      // A failing poll is often a connection that was renamed or removed;
      // the refreshed list moves the active tab to one that exists.
      refetchConnections();
    }
  );

  const activeConnection: ConnectionInfo | undefined = connections.find((c) => c.id === activeId);
  const activeIndex = connections.findIndex((c) => c.id === activeId);

  return (
    <>
      {notification && (
        <Notification
          message={notification.message}
          type={notification.type}
          onDismiss={() => setNotification(null)}
        />
      )}

      <ConnectionTabs connections={connections} activeId={activeId} onSelect={setActiveId} />

      <div className="container">
        {/*
          `key={activeId}` remounts the dashboard on every connection switch.
          Without it React reuses the component across client→client switches,
          so if the newly-selected connection's config request fails the cards
          keep showing the PREVIOUS connection's values — and Save would write
          them to the new connection's config file.
        */}
        {activeId && activeConnection?.type === "server" ? (
          <ServerDashboard
            key={activeId}
            connId={activeId}
            metrics={metrics}
            refreshTick={metricsTick}
            metricsPollStatus={metricsPollStatus}
            pluginConfig={pluginConfig}
            pluginSchema={pluginSchema}
            activeConnectionIndex={Math.max(activeIndex, 0)}
            onNotify={notify}
            onPluginConfigSaved={setPluginConfig}
          />
        ) : activeId ? (
          <ClientDashboard
            key={activeId}
            connId={activeId}
            metrics={metrics}
            refreshTick={metricsTick}
            metricsPollStatus={metricsPollStatus}
            pluginConfig={pluginConfig}
            pluginSchema={pluginSchema}
            activeConnectionIndex={Math.max(activeIndex, 0)}
            onNotify={notify}
            onPluginConfigSaved={setPluginConfig}
          />
        ) : !connectionsLoaded ? (
          <p>Loading connections…</p>
        ) : (
          // `[]` means the plugin is running no connection, typically
          // because a connection failed validation and aborted the start.
          // The configuration editor is the way to fix that, so it stays
          // available.
          <section className="page-group" id="noConnectionsGroup">
            <div className="page-group-header">
              <h2>No running connections</h2>
              <p>
                The plugin reports no running connections. Check the Signal K server log for a
                configuration error, fix it below or in the plugin configuration panel, and save.
                This page checks again every 15 seconds.
              </p>
            </div>
            <div className="page-group-content">
              <ConfigFileEditorCard
                pluginConfig={pluginConfig}
                pluginSchema={pluginSchema}
                activeConnectionIndex={0}
                totalConnections={1}
                tokenHelpText={getTokenHelpText()}
                onNotify={notify}
                onConfigSaved={setPluginConfig}
              />
            </div>
          </section>
        )}
      </div>
    </>
  );
}
