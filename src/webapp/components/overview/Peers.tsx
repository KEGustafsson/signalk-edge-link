import React from "react";
import { CONTACT_LOST_MS } from "../../../shared/link-health";
import { LinkPeer } from "../../types";
import { delayText, lossText } from "./KeyFigures";

function lastHeard(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 10) return "now";
  if (seconds < 120) return `${seconds} s ago`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

function heading(live: number): string {
  if (live === 0) return "No sender in contact";
  return live === 1 ? "One sender in contact" : `${live} senders in contact`;
}

/** Who sends to this server, and who did before going quiet. */
export function Peers({ peers }: { peers: LinkPeer[] }) {
  if (peers.length === 0) return null;
  const isQuiet = (peer: LinkPeer) => peer.lastSeenMs >= CONTACT_LOST_MS;
  const sorted = [...peers].sort((a, b) => a.lastSeenMs - b.lastSeenMs);
  return (
    <section className="panel">
      <h3>{heading(peers.filter((peer) => !isQuiet(peer)).length)}</h3>
      <table className="plain-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Last heard</th>
            <th scope="col">Delay</th>
            <th scope="col">Lost</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((peer, i) => {
            // Figures from before it went quiet say nothing about now.
            const { rtt, packetLoss } = isQuiet(peer) ? ({} as LinkPeer) : peer;
            return (
              <tr key={peer.name ?? `unnamed-${i}`} data-quiet={isQuiet(peer)}>
                <td>{peer.name ?? "Unnamed sender"}</td>
                <td>{lastHeard(peer.lastSeenMs)}</td>
                <td>{rtt === undefined ? "–" : delayText(rtt)}</td>
                <td>{packetLoss === undefined ? "–" : lossText(packetLoss)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
