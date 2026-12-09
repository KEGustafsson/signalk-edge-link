import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  ConfigLoadState,
  MetricsData,
  MonitoringData,
  CongestionData,
  BondingData,
  DeltaTimerConfig,
  SubscriptionConfig,
  SentenceFilterConfig
} from "../types";
import {
  configPath,
  monitoringPath,
  congestionPath,
  bondingPath,
  bondingFailoverPath
} from "../utils";
import { MetricsPollStatus } from "../hooks/useMetricsPolling";
import { useApi, ApiError, readErrorMessage } from "../hooks/useApi";
import { getTokenHelpText } from "../utils/apiFetch";
import { MetricsCard } from "./cards/MetricsCard";
import { NetworkQualityCard } from "./cards/NetworkQualityCard";
import { BandwidthCard } from "./cards/BandwidthCard";
import { PathAnalyticsCard } from "./cards/PathAnalyticsCard";
import { CongestionControlCard } from "./cards/CongestionControlCard";
import { BondingCard } from "./cards/BondingCard";
import { FleetCard } from "./cards/FleetCard";
import { MonitoringAlertsCard } from "./cards/MonitoringAlertsCard";
import { StatusCard } from "./cards/StatusCard";
import { DeltaTimerCard } from "./cards/DeltaTimerCard";
import { SubscriptionCard } from "./cards/SubscriptionCard";
import { SentenceFilterCard } from "./cards/SentenceFilterCard";
import { ConfigFileEditorCard } from "./cards/ConfigFileEditorCard";

const LOADING: ConfigLoadState = { loading: true, error: null, empty: false };

type ConfigFile = "delta_timer.json" | "subscription.json" | "sentence_filter.json";

// Shape checks for what each card reads. The server answers `{}` for a
// missing, unreadable or unparsable file, which the cards would otherwise
// render as "Delta Timer:  ms" and similar.
const isDeltaTimer = (v: unknown): v is DeltaTimerConfig =>
  typeof (v as DeltaTimerConfig)?.deltaTimer === "number";
// `context` may be omitted: the runtime and the config reference default it
// to "*". Treating such a file as empty showed defaults, and Save then wrote
// `subscribe: []` over the operator's paths.
const isSubscription = (v: unknown): v is SubscriptionConfig => {
  const context = (v as SubscriptionConfig)?.context;
  return (
    (context === undefined || typeof context === "string") &&
    Array.isArray((v as SubscriptionConfig)?.subscribe)
  );
};
const withDefaultContext = (cfg: SubscriptionConfig | null): SubscriptionConfig | null =>
  cfg && cfg.context === undefined ? { ...cfg, context: "*" } : cfg;
const isSentenceFilter = (v: unknown): v is SentenceFilterConfig =>
  Array.isArray((v as SentenceFilterConfig)?.excludedSentences);

interface FileResult<T> {
  config: T | null;
  state: ConfigLoadState;
  unauthorized: boolean;
}

type Setter<T> = (value: T) => void;
interface ConfigSetters {
  setDeltaTimer: Setter<DeltaTimerConfig | null>;
  setDeltaTimerLoad: Setter<ConfigLoadState>;
  setSubscription: Setter<SubscriptionConfig | null>;
  setSubscriptionLoad: Setter<ConfigLoadState>;
  setSentenceFilter: Setter<SentenceFilterConfig | null>;
  setSentenceFilterLoad: Setter<ConfigLoadState>;
}

interface FileHandler {
  isValid: (v: unknown) => v is unknown;
  setLoad: (s: ConfigSetters, state: ConfigLoadState) => void;
  apply: (s: ConfigSetters, r: FileResult<unknown>) => void;
}

const FILES: Record<ConfigFile, FileHandler> = {
  "delta_timer.json": {
    isValid: isDeltaTimer,
    setLoad: (s, state) => s.setDeltaTimerLoad(state),
    apply: (s, r) => {
      s.setDeltaTimer(r.config as DeltaTimerConfig | null);
      s.setDeltaTimerLoad(r.state);
    }
  },
  "subscription.json": {
    isValid: isSubscription,
    setLoad: (s, state) => s.setSubscriptionLoad(state),
    apply: (s, r) => {
      s.setSubscription(withDefaultContext(r.config as SubscriptionConfig | null));
      s.setSubscriptionLoad(r.state);
    }
  },
  "sentence_filter.json": {
    isValid: isSentenceFilter,
    setLoad: (s, state) => s.setSentenceFilterLoad(state),
    apply: (s, r) => {
      s.setSentenceFilter(r.config as SentenceFilterConfig | null);
      s.setSentenceFilterLoad(r.state);
    }
  }
};

const ALL_FILES: ConfigFile[] = ["delta_timer.json", "subscription.json", "sentence_filter.json"];

interface Props {
  connId: string;
  metrics: MetricsData | null;
  pluginConfig: Record<string, unknown> | null;
  pluginSchema: Record<string, unknown> | null;
  activeConnectionIndex: number;
  onNotify: (msg: string, type: string) => void;
  onPluginConfigSaved: (cfg: Record<string, unknown>) => void;
  /** Increments on each metrics poll; re-fetches the v3 monitoring surfaces. */
  refreshTick?: number;
  metricsPollStatus?: MetricsPollStatus;
}

export function ClientDashboard({
  connId,
  metrics,
  pluginConfig,
  pluginSchema,
  activeConnectionIndex,
  onNotify,
  onPluginConfigSaved,
  refreshTick = 0,
  metricsPollStatus
}: Props) {
  const [deltaTimer, setDeltaTimer] = useState<DeltaTimerConfig | null>(null);
  const [subscription, setSubscription] = useState<SubscriptionConfig | null>(null);
  const [sentenceFilter, setSentenceFilter] = useState<SentenceFilterConfig | null>(null);
  const [monitoring, setMonitoring] = useState<MonitoringData | null>(null);
  const [congestion, setCongestion] = useState<CongestionData | null>(null);
  const [bonding, setBonding] = useState<BondingData | null>(null);
  const [deltaTimerLoad, setDeltaTimerLoad] = useState<ConfigLoadState>(LOADING);
  const [subscriptionLoad, setSubscriptionLoad] = useState<ConfigLoadState>(LOADING);
  const [sentenceFilterLoad, setSentenceFilterLoad] = useState<ConfigLoadState>(LOADING);
  const [failoverPending, setFailoverPending] = useState(false);
  // The ref closes the gap before the disabled button re-renders: two clicks
  // in one frame each flipped the active link.
  const failoverPendingRef = useRef(false);
  const { request, authMessage } = useApi();
  // Bumped by a full load (mount or connection switch): discards every older load.
  const loadEpochRef = useRef(0);
  const fileEpochRef = useRef<Record<ConfigFile, number>>({
    "delta_timer.json": 0,
    "subscription.json": 0,
    "sentence_filter.json": 0
  });
  const v3EpochRef = useRef(0);
  const setters = useMemo<ConfigSetters>(
    () => ({
      setDeltaTimer,
      setDeltaTimerLoad,
      setSubscription,
      setSubscriptionLoad,
      setSentenceFilter,
      setSentenceFilterLoad
    }),
    []
  );

  // Each file loads on its own: a failed GET used to be stored as null with no
  // error, the card showed defaults, and Save then overwrote the real file.
  const loadFile = useCallback(
    async <T,>(file: ConfigFile, isValid: (v: unknown) => v is T): Promise<FileResult<T>> => {
      try {
        const res = await request(configPath(connId, file));
        if (!res.ok) {
          const message = await readErrorMessage(res, `HTTP ${res.status}`);
          return {
            config: null,
            state: { loading: false, error: message, empty: false },
            unauthorized: false
          };
        }
        const body: unknown = await res.json();
        return isValid(body)
          ? {
              config: body,
              state: { loading: false, error: null, empty: false },
              unauthorized: false
            }
          : {
              config: null,
              state: { loading: false, error: null, empty: true },
              unauthorized: false
            };
      } catch (err: unknown) {
        const e = err as ApiError;
        return {
          config: null,
          state: { loading: false, error: e?.message || String(err), empty: false },
          unauthorized: Boolean(e?.isUnauthorized)
        };
      }
    },
    [connId, request]
  );

  const reportLoad = useCallback(
    (results: Array<[ConfigFile, FileResult<unknown>]>) => {
      if (results.some(([, r]) => r.unauthorized)) {
        onNotify(authMessage("loading connection configuration"), "error");
        return;
      }
      const failed = results.filter(([, r]) => r.state.error);
      if (failed.length > 0) {
        onNotify(
          `Error loading configurations: ${failed.map(([f, r]) => `${f}: ${r.state.error}`).join("; ")}`,
          "error"
        );
      }
    },
    [authMessage, onNotify]
  );

  // Load (or reload) the given files. A newer load of the same file, or a
  // connection switch, discards an older one's result; loads of different
  // files do not cancel each other.
  const loadSome = useCallback(
    async (files: ConfigFile[]) => {
      const connEpoch = loadEpochRef.current;
      const mine = files.map((f) => ++fileEpochRef.current[f]);
      for (const f of files) FILES[f].setLoad(setters, LOADING);
      const results = await Promise.all(files.map((f) => loadFile(f, FILES[f].isValid)));
      if (connEpoch !== loadEpochRef.current) return;
      const current = files
        .map((f, i): [ConfigFile, FileResult<unknown>] => [f, results[i]])
        .filter(([f], i) => fileEpochRef.current[f] === mine[i]);
      for (const [f, r] of current) FILES[f].apply(setters, r);
      reportLoad(current);
    },
    [loadFile, reportLoad, setters]
  );

  const loadConfigs = useCallback(() => {
    ++loadEpochRef.current;
    return loadSome(ALL_FILES);
  }, [loadSome]);

  // Retry reloads only the file that failed: reloading all three replaced the
  // other cards' configs and reset their unsaved edits.
  const retryDeltaTimer = useCallback(() => loadSome(["delta_timer.json"]), [loadSome]);
  const retrySubscription = useCallback(() => loadSome(["subscription.json"]), [loadSome]);
  const retrySentenceFilter = useCallback(() => loadSome(["sentence_filter.json"]), [loadSome]);

  useEffect(() => {
    loadConfigs();
  }, [loadConfigs]);

  useEffect(() => {
    if ((metrics?.protocolVersion ?? 1) < 2) return;

    const epoch = ++v3EpochRef.current;
    const loadV3 = async () => {
      let authFailed = false;
      const guard = (p: Promise<Response>) =>
        p.catch((err: unknown) => {
          if ((err as ApiError)?.isUnauthorized) authFailed = true;
          return null;
        });
      try {
        const [alertsRes, plRes, rtxRes, congRes, bondRes] = await Promise.all([
          guard(request(monitoringPath(connId, "alerts"))),
          guard(request(monitoringPath(connId, "packet-loss"))),
          guard(request(monitoringPath(connId, "retransmissions"))),
          guard(request(congestionPath(connId))),
          guard(request(bondingPath(connId)))
        ]);

        if (epoch !== v3EpochRef.current) return;

        const mon: MonitoringData = {};
        if (alertsRes?.ok) mon.alerts = await alertsRes.json();
        if (plRes?.ok) mon.packetLoss = await plRes.json();
        if (rtxRes?.ok) mon.retransmissions = await rtxRes.json();
        const cong = congRes?.ok ? await congRes.json() : null;
        const bond = bondRes?.ok ? await bondRes.json() : null;

        // Re-check after decoding, not only after the fetches: every `.json()`
        // above is another await, and a failover landing in that gap claims the
        // epoch. Without this the stale poll would still win the last write and
        // put the pre-failover active link back on the card.
        if (epoch !== v3EpochRef.current) return;

        setMonitoring(mon);
        setCongestion(cong);
        setBonding(bond);

        // Surface an auth failure once instead of silently rendering empty v3
        // cards — a misconfigured token otherwise looks like "no v3 data".
        if (authFailed) {
          onNotify(authMessage("loading advanced (v3) monitoring"), "error");
        }
      } catch {
        // ignore non-auth transient errors (cards simply stay empty)
      }
    };

    loadV3();
    // `refreshTick` advances on every metrics poll. Without it these deps are
    // all stable after the first poll, so bonding "Active Link", per-link RTT
    // and loss, the congestion delta timer, and Active Alerts would stay frozen
    // at their page-load values while the metrics card advertises a 15s refresh.
  }, [connId, metrics?.protocolVersion, refreshTick, request, authMessage, onNotify]);

  const handleFailover = async () => {
    if (failoverPendingRef.current) return;
    failoverPendingRef.current = true;
    setFailoverPending(true);
    try {
      const res = await request(bondingFailoverPath(connId), { method: "POST" });
      if (res.ok) {
        const result = await res.json();
        onNotify(`Failover complete. Active link: ${result.activeLink}`, "success");
        // Refresh immediately: otherwise the card below still shows the old
        // active link until the next poll, contradicting this notification.
        //
        // Claiming the v3 epoch first discards any poll already in flight — its
        // response predates the failover, so letting it resolve would put the
        // stale active link straight back on the card.
        const epoch = ++v3EpochRef.current;
        const bondRes = await request(bondingPath(connId)).catch(() => null);
        if (!bondRes?.ok) return;
        const bond = await bondRes.json();
        // Decoding is another await, so re-check: a newer refresh claiming the
        // epoch in that gap must win over this response, not the other way
        // round.
        if (epoch !== v3EpochRef.current) return;
        setBonding(bond);
      } else {
        const err = await res.json();
        onNotify(
          res.status === 401
            ? authMessage("triggering failover")
            : `Failover failed: ${err.error || "Unknown error"}`,
          "error"
        );
      }
    } catch (err: unknown) {
      const e = err as ApiError;
      onNotify(
        e.isUnauthorized ? authMessage("triggering failover") : `Failover failed: ${e.message}`,
        "error"
      );
    } finally {
      failoverPendingRef.current = false;
      setFailoverPending(false);
    }
  };

  const isV3 = (metrics?.protocolVersion ?? 1) >= 2;

  return (
    <>
      <section className="page-group" id="configurationGroup">
        <div className="page-group-header">
          <h2>Configuration</h2>
          <p>Set up transmission behavior and plugin-level parameters.</p>
        </div>
        <div className="page-group-content">
          <DeltaTimerCard
            connId={connId}
            config={deltaTimer}
            onNotify={onNotify}
            onSaved={(cfg) => {
              setDeltaTimer(cfg);
              setDeltaTimerLoad({ loading: false, error: null, empty: false });
            }}
            loadState={deltaTimerLoad}
            onRetryLoad={retryDeltaTimer}
          />
          <SubscriptionCard
            connId={connId}
            config={subscription}
            onNotify={onNotify}
            onSaved={(cfg) => {
              setSubscription(cfg);
              setSubscriptionLoad({ loading: false, error: null, empty: false });
            }}
            loadState={subscriptionLoad}
            onRetryLoad={retrySubscription}
          />
          <SentenceFilterCard
            connId={connId}
            config={sentenceFilter}
            onNotify={onNotify}
            onSaved={(cfg) => {
              setSentenceFilter(cfg);
              setSentenceFilterLoad({ loading: false, error: null, empty: false });
            }}
            loadState={sentenceFilterLoad}
            onRetryLoad={retrySentenceFilter}
          />
        </div>
      </section>

      <section className="page-group" id="operationsGroup">
        <div className="page-group-header">
          <h2>Operations & Monitoring</h2>
          <p>Track transmission quality, reliability, and runtime performance.</p>
        </div>
        <div className="page-group-content">
          <MetricsCard metrics={metrics} pollStatus={metricsPollStatus} />
          {isV3 && (
            <>
              <NetworkQualityCard metrics={metrics} />
              <BandwidthCard metrics={metrics} />
              <PathAnalyticsCard metrics={metrics} />
              <CongestionControlCard data={congestion} />
              <BondingCard
                data={bonding}
                onFailover={handleFailover}
                failoverPending={failoverPending}
              />
              <FleetCard fleet={metrics?.fleet} mode="client" />
              <MonitoringAlertsCard data={monitoring} />
            </>
          )}
          <StatusCard
            deltaTimer={deltaTimer}
            subscription={subscription}
            sentenceFilter={sentenceFilter}
          />
        </div>
      </section>

      <section className="page-group" id="advancedGroup">
        <div className="page-group-header">
          <h2>Advanced</h2>
          <p>Full plugin configurator (JSON editor).</p>
        </div>
        <div className="page-group-content">
          <ConfigFileEditorCard
            pluginConfig={pluginConfig}
            pluginSchema={pluginSchema}
            activeConnectionIndex={activeConnectionIndex}
            totalConnections={1}
            tokenHelpText={getTokenHelpText()}
            onNotify={onNotify}
            onConfigSaved={onPluginConfigSaved}
          />
        </div>
      </section>
    </>
  );
}
