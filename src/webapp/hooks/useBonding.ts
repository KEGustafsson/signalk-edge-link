import { useCallback, useEffect, useRef, useState } from "react";
import { BondingData } from "../types";
import { bondingFailoverPath, bondingPath } from "../utils";
import { withTimeout } from "../utils/withTimeout";
import { useApi, ApiError, readErrorMessage } from "./useApi";

type Notify = (message: string, type: string) => void;

/** Bonding state of a connection, refreshed on every `refreshTick`, and manual failover. */
export function useBonding(
  connId: string,
  enabled: boolean,
  refreshTick: number,
  onNotify: Notify
) {
  const [bonding, setBonding] = useState<BondingData | null>(null);
  const [failoverPending, setFailoverPending] = useState(false);
  // The ref closes the gap before the disabled button re-renders: two clicks
  // in one frame each flipped the active link.
  const pendingRef = useRef(false);
  // Claimed by every load. A poll that started before a failover answers with
  // the old active link, so only the newest claim may write state.
  const epochRef = useRef(0);
  const { request, authMessage } = useApi();

  const load = useCallback(async () => {
    const epoch = ++epochRef.current;
    try {
      const controller = new AbortController();
      const res = await withTimeout(
        request(bondingPath(connId), { signal: controller.signal }),
        controller
      );
      if (!res.ok) return;
      const data = await withTimeout<BondingData>(res.json(), controller);
      if (epoch === epochRef.current) setBonding(data);
    } catch {
      // Auth failures raise the token form through useApi; anything else keeps
      // the last known state until the next refresh.
    }
  }, [connId, request]);

  useEffect(() => {
    if (enabled) load();
  }, [enabled, load, refreshTick]);

  useEffect(
    () => () => {
      epochRef.current++;
    },
    []
  );

  const failover = useCallback(async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setFailoverPending(true);
    try {
      const res = await request(bondingFailoverPath(connId), { method: "POST" });
      if (!res.ok) throw new Error(await readErrorMessage(res, "Unknown error"));
      const result = await res.json();
      onNotify(`Switched. Now using the ${result.activeLink} link.`, "success");
      // Without this the card shows the old link until the next refresh,
      // contradicting the message above.
      await load();
    } catch (err: unknown) {
      const e = err as ApiError;
      onNotify(
        e.isUnauthorized ? authMessage("switching links") : `Could not switch links: ${e.message}`,
        "error"
      );
    } finally {
      pendingRef.current = false;
      setFailoverPending(false);
    }
  }, [connId, request, authMessage, onNotify, load]);

  return { bonding, failover, failoverPending };
}
