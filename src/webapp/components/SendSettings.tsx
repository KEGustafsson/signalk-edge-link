import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  ConfigLoadState,
  DeltaTimerConfig,
  SubscriptionConfig,
  SentenceFilterConfig
} from "../types";
import { configPath } from "../utils";
import { useApi, ApiError, readErrorMessage } from "../hooks/useApi";
import { DeltaTimerCard } from "./cards/DeltaTimerCard";
import { SubscriptionCard } from "./cards/SubscriptionCard";
import { SentenceFilterCard } from "./cards/SentenceFilterCard";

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
  onNotify: (msg: string, type: string) => void;
}

/** What a client sends and how often: its three runtime files, applied without a restart. */
export function SendSettings({ connId, onNotify }: Props) {
  const [deltaTimer, setDeltaTimer] = useState<DeltaTimerConfig | null>(null);
  const [subscription, setSubscription] = useState<SubscriptionConfig | null>(null);
  const [sentenceFilter, setSentenceFilter] = useState<SentenceFilterConfig | null>(null);
  const [deltaTimerLoad, setDeltaTimerLoad] = useState<ConfigLoadState>(LOADING);
  const [subscriptionLoad, setSubscriptionLoad] = useState<ConfigLoadState>(LOADING);
  const [sentenceFilterLoad, setSentenceFilterLoad] = useState<ConfigLoadState>(LOADING);
  const { request, authMessage } = useApi();
  // Bumped by a full load (mount or connection switch): discards every older load.
  const loadEpochRef = useRef(0);
  const fileEpochRef = useRef<Record<ConfigFile, number>>({
    "delta_timer.json": 0,
    "subscription.json": 0,
    "sentence_filter.json": 0
  });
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

  return (
    <div className="settings-stack">
      <p className="page-intro">Changes here apply as soon as you save. Nothing restarts.</p>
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
  );
}
