import React from "react";
import { CONTACT_LOST_MS } from "../../../shared/link-health";
import { LinkPeer } from "../../types";

function lastHeard(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 10) return "now";
  if (seconds < 120) return `${seconds} s ago`;
  return `${Math.round(seconds / 60)} min ago`;
}

/** Who sends to this server right now. */
export function Peers({ peers }: { peers: LinkPeer[] }) {
  if (peers.length === 0) return null;
  const sorted = [...peers].sort((a, b) => a.lastSeenMs - b.lastSeenMs);
  return (
    <section className="panel">
      <h3>{peers.length === 1 ? "Connected sender" : `${peers.length} connected senders`}</h3>
      <table className="plain-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Last heard</th>
            <th scope="col">Delay</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((peer, i) => (
            <tr
              key={`${peer.name ?? "unnamed"}-${i}`}
              data-quiet={peer.lastSeenMs > CONTACT_LOST_MS}
            >
              <td>{peer.name ?? "Unnamed sender"}</td>
              <td>{lastHeard(peer.lastSeenMs)}</td>
              <td>{peer.rtt === undefined ? "–" : `${Math.round(peer.rtt)} ms`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
