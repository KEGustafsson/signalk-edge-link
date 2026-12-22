import React, { useCallback, useState } from "react";
import { useBonding } from "../hooks/useBonding";
import { useMetricsPolling } from "../hooks/useMetricsPolling";
import { LinkTab } from "../hooks/useRoute";
import { ConnectionInfo, MetricsData } from "../types";
import { BondingCard } from "./cards/BondingCard";
import { roleText } from "./ConnectionsHome";
import { HealthPanel } from "./HealthPanel";
import { KeyFigures } from "./overview/KeyFigures";
import { Peers } from "./overview/Peers";
import { RateChart } from "./overview/RateChart";
import { TopPaths } from "./overview/TopPaths";
import { PollStatus } from "./PollStatus";
import { SendSettings } from "./SendSettings";
import { PluginConfigProps, TechnicalDetails } from "./TechnicalDetails";

const TAB_LABELS: Record<LinkTab, string> = {
  overview: "Overview",
  send: "What to send",
  details: "Details"
};

interface TabsProps {
  tabs: LinkTab[];
  active: LinkTab;
  onSelect: (tab: LinkTab) => void;
}

function Tabs({ tabs, active, onSelect }: TabsProps) {
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(active) + step + tabs.length) % tabs.length];
    onSelect(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label="Connection" onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          id={`tab-${tab}`}
          aria-controls={tab === active ? `panel-${tab}` : undefined}
          aria-selected={tab === active}
          tabIndex={tab === active ? 0 : -1}
          onClick={() => onSelect(tab)}
        >
          {TAB_LABELS[tab]}
        </button>
      ))}
    </div>
  );
}

interface OverviewProps {
  connection: ConnectionInfo;
  metrics: MetricsData | null;
  stale: boolean;
  bonding: ReturnType<typeof useBonding>;
}

function Overview({ connection, metrics, stale, bonding }: OverviewProps) {
  const isSender = connection.type === "client";
  const health = metrics?.health ?? connection.health;
  const contact = health?.checks.find((check) => check.id === "contact")?.state;
  // A rate without contact reads as data being delivered. It is only leaving.
  const showFigures = metrics !== null && (contact === "pass" || contact === "unknown");
  const history = metrics?.bandwidth?.history;

  return (
    <>
      {health && <HealthPanel health={health} stale={stale} />}
      {showFigures && (
        <>
          <KeyFigures metrics={metrics} />
          {history && (
            <section className="panel">
              <RateChart history={history} direction={isSender ? "out" : "in"} />
            </section>
          )}
        </>
      )}
      <BondingCard
        data={bonding.bonding}
        onFailover={bonding.failover}
        failoverPending={bonding.failoverPending}
      />
      {metrics?.peers && <Peers peers={metrics.peers} />}
      {showFigures && <TopPaths metrics={metrics} />}
    </>
  );
}

interface Props extends PluginConfigProps {
  connection: ConnectionInfo;
  connectionIndex: number;
  /** False when this is the only connection, so there is no list to go back to. */
  hasSiblings: boolean;
  /** The server stopped listing it; the view stays for its unsaved edits. */
  missing?: boolean;
  /** Called when the user goes to the list. The address alone does not always change. */
  onLeave: () => void;
  tab: LinkTab;
  onTab: (tab: LinkTab) => void;
  onNotify: (msg: string, type: string) => void;
  /** Called when metrics fail: the connection may have been renamed or removed. */
  onMetricsUnavailable: () => void;
}

/** One connection. Mount it with `key={connection.id}`: all its state belongs to that connection. */
export function ConnectionView({
  connection,
  connectionIndex,
  hasSiblings,
  missing = false,
  onLeave,
  tab,
  onTab,
  onNotify,
  onMetricsUnavailable,
  ...pluginConfig
}: Props) {
  const [metrics, setMetrics] = useState<MetricsData | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const onData = useCallback((data: MetricsData) => {
    setMetrics(data);
    setRefreshTick((tick) => tick + 1);
  }, []);
  const pollStatus = useMetricsPolling(connection.id, onData, onMetricsUnavailable);

  // With a modifier key or another button the list opens somewhere else, and
  // this page keeps its edits.
  const leave = (event: React.MouseEvent) => {
    const { button, altKey, ctrlKey, metaKey, shiftKey } = event;
    if (button === 0 && !altKey && !ctrlKey && !metaKey && !shiftKey) onLeave();
  };

  const isSender = connection.type === "client";
  const isAdvanced = (connection.protocolVersion ?? metrics?.protocolVersion ?? 1) >= 2;
  const tabs: LinkTab[] = isSender ? ["overview", "send", "details"] : ["overview", "details"];
  const active = tabs.includes(tab) ? tab : "overview";
  // Here and not in the overview: changing tabs must not forget a switch of
  // links that is still under way, or a second click would undo it.
  const bonding = useBonding(
    connection.id,
    isSender && isAdvanced && active === "overview",
    refreshTick,
    onNotify
  );
  // Tabs that hold forms stay mounted once opened, so changing tabs keeps
  // unsaved edits.
  const [opened, setOpened] = useState<ReadonlySet<LinkTab>>(new Set([active]));
  if (!opened.has(active)) setOpened(new Set([...opened, active]));

  return (
    <article className="connection">
      {hasSiblings && (
        <a className="back-link" href="#/" onClick={leave}>
          All connections
        </a>
      )}
      <h2 className="page-title" tabIndex={-1}>
        {connection.name || connection.id}
      </h2>
      <p className="page-intro">{roleText(connection)}</p>
      <Tabs tabs={tabs} active={active} onSelect={onTab} />
      {missing ? (
        <div className="notice" data-level="attention" role="alert">
          <strong>The server does not list this connection at the moment.</strong> It may be
          restarting. If it was renamed or removed, go to{" "}
          <a href="#/" onClick={leave}>
            all connections
          </a>
          .
        </div>
      ) : (
        <PollStatus status={pollStatus} hasData={metrics !== null} />
      )}

      <div role="tabpanel" id={`panel-${active}`} aria-labelledby={`tab-${active}`}>
        {active === "overview" && (
          <Overview
            connection={connection}
            metrics={metrics}
            stale={missing || pollStatus.lastError !== null}
            bonding={bonding}
          />
        )}
        {opened.has("send") && (
          <div hidden={active !== "send"}>
            <SendSettings connId={connection.id} onNotify={onNotify} />
          </div>
        )}
        {opened.has("details") && (
          <div hidden={active !== "details"}>
            <TechnicalDetails
              connection={connection}
              connectionIndex={connectionIndex}
              metrics={metrics}
              refreshTick={refreshTick}
              visible={active === "details"}
              onNotify={onNotify}
              {...pluginConfig}
            />
          </div>
        )}
      </div>
    </article>
  );
}
