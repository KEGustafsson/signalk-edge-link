/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { BondingCard } from "../../../../src/webapp/components/cards/BondingCard";
import type { BondingData } from "../../../../src/webapp/types";

describe("BondingCard", () => {
  test("renders nothing when disabled or null", () => {
    const { container } = render(<BondingCard data={null} onFailover={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    const { container: c2 } = render(
      <BondingCard data={{ enabled: false } as BondingData} onFailover={() => {}} />
    );
    expect(c2).toBeEmptyDOMElement();
  });

  test("renders links, active badge and down status", () => {
    const data = {
      enabled: true,
      mode: "main-backup",
      activeLink: "primary",
      links: {
        primary: { status: "active", rtt: 40, loss: 0.01 },
        backup: { status: "down", rtt: 0, loss: 1 }
      }
    } as unknown as BondingData;
    render(<BondingCard data={data} onFailover={() => {}} />);
    expect(screen.getByText("Connection Bonding")).toBeInTheDocument();
    expect(screen.getByText("main backup")).toBeInTheDocument();
    // "ACTIVE" appears both as the active badge and the uppercased status.
    expect(screen.getAllByText("ACTIVE").length).toBeGreaterThan(0);
    expect(screen.getByText("DOWN")).toBeInTheDocument();
  });

  test("Force Failover button calls handler", () => {
    const onFailover = jest.fn();
    render(
      <BondingCard
        data={{ enabled: true, activeLink: "primary" } as BondingData}
        onFailover={onFailover}
      />
    );
    fireEvent.click(screen.getByText("Force Failover"));
    expect(onFailover).toHaveBeenCalledTimes(1);
  });

  test("a link never answered reads N/A and its UNKNOWN status is not styled as success", () => {
    const data = {
      enabled: true,
      activeLink: "primary",
      links: {
        primary: {
          status: "active",
          rtt: 35,
          loss: 0,
          heartbeatsSent: 10,
          heartbeatResponses: 10
        },
        backup: { status: "unknown", rtt: 0, loss: 0, heartbeatsSent: 0, heartbeatResponses: 0 }
      }
    } as unknown as BondingData;
    const { container } = render(<BondingCard data={data} onFailover={() => {}} />);
    const backup = container.querySelectorAll(".bonding-link")[1];
    expect(backup).toHaveTextContent("RTT:N/A");
    expect(backup).toHaveTextContent("Packet Loss:N/A");
    const unknownBadge = screen.getByText("UNKNOWN");
    expect(unknownBadge).not.toHaveClass("success");
    const primary = container.querySelectorAll(".bonding-link")[0];
    expect(primary).toHaveTextContent("RTT:35 ms");
    expect(primary).toHaveTextContent("Packet Loss:0.0%");
  });

  test("Force Failover is disabled while a failover is pending", () => {
    render(
      <BondingCard
        data={{ enabled: true, activeLink: "primary" } as BondingData}
        onFailover={() => {}}
        failoverPending
      />
    );
    expect(screen.getByText("Failing over…")).toBeDisabled();
  });
});
