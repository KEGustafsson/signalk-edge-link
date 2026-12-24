import React, { useState } from "react";
import { useLinkMonitoring } from "../hooks/useLinkMonitoring";
import { ConnectionInfo, MetricsData } from "../types";
import { copyText } from "../utils/clipboard";
import { getTokenHelpText } from "../utils/apiFetch";
import { BandwidthCard } from "./cards/BandwidthCard";
import { ConfigFileEditorCard } from "./cards/ConfigFileEditorCard";
import { CongestionControlCard } from "./cards/CongestionControlCard";
import { FleetCard } from "./cards/FleetCard";
import { MetricsCard } from "./cards/MetricsCard";
import { MonitoringAlertsCard } from "./cards/MonitoringAlertsCard";
import { NetworkQualityCard } from "./cards/NetworkQualityCard";
import { PathAnalyticsCard } from "./cards/PathAnalyticsCard";

export interface PluginConfigProps {
  pluginConfig: Record<string, unknown> | null;
  pluginSchema: Record<string, unknown> | null;
  onPluginConfigSaved: (cfg: Record<string, unknown>) => void;
}

interface Props extends PluginConfigProps {
  connection: ConnectionInfo;
  connectionIndex: number;
  metrics: MetricsData | null;
  /** Increments on each metrics poll. */
  refreshTick: number;
  /** False while another tab is shown: nothing is requested then. */
  visible: boolean;
  onNotify: (msg: string, type: string) => void;
}

/** Everything the server knows about the connection, as text for a support request. */
export function buildReport(connection: ConnectionInfo, metrics: MetricsData | null): string {
  return JSON.stringify(
    { createdAt: new Date().toISOString(), connection, metrics },
    // Descriptions of path categories, the same for everyone.
    (key, value) => (key === "pathCategories" ? undefined : value),
    2
  );
}

/** Every counter and the raw configuration, for people who want the numbers. */
export function TechnicalDetails({
  connection,
  connectionIndex,
  metrics,
  refreshTick,
  visible,
  pluginConfig,
  pluginSchema,
  onPluginConfigSaved,
  onNotify
}: Props) {
  const isSender = connection.type === "client";
  const isAdvanced = (metrics?.protocolVersion ?? 1) >= 2;
  const { monitoring, congestion } = useLinkMonitoring(
    connection.id,
    visible && isAdvanced,
    isSender,
    refreshTick
  );
  // Mounted when first opened and kept, so folding it keeps unsaved text.
  const [editorOpened, setEditorOpened] = useState(false);

  const copyReport = async () => {
    const copied = await copyText(buildReport(connection, metrics));
    onNotify(
      copied
        ? "Report copied. It holds no keys, but it can name addresses and senders."
        : "This browser did not allow copying.",
      copied ? "success" : "error"
    );
  };

  return (
    <>
      <div className="details-toolbar">
        <p className="page-intro">
          Every counter for this connection. Nothing here needs watching: the Overview tells you
          when something is wrong.
        </p>
        <button type="button" className="btn btn-secondary" onClick={copyReport}>
          Copy report for support
        </button>
      </div>
      {metrics && (
        <div className="details-columns">
          <MetricsCard metrics={metrics} />
          {isAdvanced && (
            <>
              <NetworkQualityCard metrics={metrics} />
              <BandwidthCard metrics={metrics} />
              {isSender && <CongestionControlCard data={congestion} />}
              <FleetCard fleet={metrics.fleet} mode={isSender ? "client" : "server"} />
              <MonitoringAlertsCard data={monitoring} />
            </>
          )}
          <PathAnalyticsCard metrics={metrics} />
        </div>
      )}
      <details className="disclosure" onToggle={() => setEditorOpened(true)}>
        <summary>Edit the whole plugin configuration as JSON</summary>
        {editorOpened && (
          <ConfigFileEditorCard
            pluginConfig={pluginConfig}
            pluginSchema={pluginSchema}
            activeConnectionIndex={connectionIndex}
            totalConnections={1}
            tokenHelpText={getTokenHelpText()}
            onNotify={onNotify}
            onConfigSaved={onPluginConfigSaved}
          />
        )}
      </details>
    </>
  );
}
