import { useEffect, useRef, useState } from "react";
import { CongestionData, MonitoringData } from "../types";
import { congestionPath, monitoringPath } from "../utils";
import { withTimeout } from "../utils/withTimeout";
import { useApi } from "./useApi";

interface LinkMonitoring {
  monitoring: MonitoringData | null;
  congestion: CongestionData | null;
}

/**
 * Alerts, loss, retransmission and congestion figures of an Advanced
 * connection. Loads while `enabled`, again on every `refreshTick`.
 */
export function useLinkMonitoring(
  connId: string,
  enabled: boolean,
  isSender: boolean,
  refreshTick: number
): LinkMonitoring {
  const [data, setData] = useState<LinkMonitoring>({ monitoring: null, congestion: null });
  const epochRef = useRef(0);
  const { request } = useApi();

  useEffect(() => {
    if (!enabled) return;
    const epoch = ++epochRef.current;

    const getJson = async <T>(url: string): Promise<T | undefined> => {
      try {
        const controller = new AbortController();
        const res = await withTimeout(request(url, { signal: controller.signal }), controller);
        return res.ok ? ((await withTimeout(res.json(), controller)) as T) : undefined;
      } catch {
        // Auth failures raise the token form through useApi; for anything else
        // the card for this figure stays empty.
        return undefined;
      }
    };

    const load = async () => {
      const [alerts, packetLoss, retransmissions, congestion] = await Promise.all([
        getJson<MonitoringData["alerts"]>(monitoringPath(connId, "alerts")),
        getJson<MonitoringData["packetLoss"]>(monitoringPath(connId, "packet-loss")),
        getJson<MonitoringData["retransmissions"]>(monitoringPath(connId, "retransmissions")),
        isSender ? getJson<CongestionData>(congestionPath(connId)) : undefined
      ]);
      if (epoch !== epochRef.current) return;
      setData({
        monitoring: { alerts, packetLoss, retransmissions },
        congestion: congestion ?? null
      });
    };
    load();
  }, [connId, enabled, isSender, refreshTick, request]);

  useEffect(
    () => () => {
      epochRef.current++;
    },
    []
  );

  return data;
}
