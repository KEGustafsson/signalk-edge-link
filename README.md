# Signal K Edge Link

[![npm version](https://img.shields.io/npm/v/signalk-edge-link)](https://www.npmjs.com/package/signalk-edge-link)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)][LICENSE]
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen)](https://nodejs.org)

A Signal K plugin that copies live vessel data from one Signal K server to another over encrypted UDP. It is built for links that drop packets, add latency or charge by the byte, such as cellular and satellite.

Typical use: a boat sends its data to a shore server, or several boats report to one hub and see each other.

![Data Connector Concept](docs/assets/dataconnectorconcept.jpg)

## What it does

- **Client connection:** subscribes to local Signal K data, batches it, compresses it (Brotli, optionally MessagePack and a path dictionary), encrypts it (AES-256-GCM) and sends it over UDP.
- **Server connection:** receives, decrypts and decompresses the packets and writes the data into its local Signal K server, keeping each value's source.
- **Advanced mode** (protocol v3) adds, for unreliable links:
  - delivery checks with retransmission (ACK/NAK)
  - path metadata (units, descriptions, zones)
  - congestion control
  - optional failover between two links (bonding)
  - monitoring and alerts
- One Signal K server can run any number of client and server connections, each with its own key and port.

## Topologies

| Setup                 | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Point to point        | One client sends to one server.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Many vessels, one hub | Several clients send to one shore server.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Bonding               | One client sends over two links (for example LTE and Starlink) and fails over between them. See [`docs/bonding.md`].                                                                                                                                                                                                                                                                                                                            |
| Relay chain           | One Signal K server runs a server and a client connection, receiving on one hop and forwarding on the next. Each hop has its own key and settings.                                                                                                                                                                                                                                                                                              |
| Fleet sharing         | Vessels reporting to a hub also receive the other vessels' data back over the same link. No inbound port is needed on the vessels, and a vessel never receives its own data. The client's heartbeats keep the vessel's NAT mapping open as long as `heartbeatInterval` is shorter than the NAT's UDP timeout; if the mapping expires, fleet data resumes when the client next sends, or, if the NAT assigned a new port, within about a minute. |

```text
  [Vessel A] ──┐             ┌──► A gets B, C
  [Vessel B] ──┼──► [Hub] ───┼──► B gets A, C
  [Vessel C] ──┘             └──► C gets A, B
```

Fleet sharing is off by default: set `fleetSharing.enabled` on the server and on each client. It needs Advanced mode, and a client cannot use it together with bonding. See [Fleet Sharing].

## Requirements

- Two Signal K servers, with Node.js 24 or later. The settings page of the plugin needs Signal K 2.24 or later.
- For an Advanced connection, Signal K Edge Link 5.0.0 or later on both ends. In a relay chain, that is every server. An Advanced connection to an earlier version does not work.
- The client can reach the server's UDP port (default `4446`).
- The same encryption key on both ends. The setup makes it. For a connection [by hand]: 32 printable ASCII characters without spaces, 64 hex characters, or base64 of exactly 32 bytes. Weak, low-variety keys are rejected whatever their length. Generate one with `openssl rand -hex 32`.

## Install

In the Signal K Admin UI, open **Apps & Plugins → Store** (before Signal K 2.28: **Appstore**), search for **Edge Link** and install **Signal K Edge Link**. Then restart Signal K.

From source:

```bash
cd ~/.signalk/node_modules
git clone https://github.com/KEGustafsson/signalk-edge-link.git
cd signalk-edge-link
npm install
npm run build
```

Then restart Signal K.

## Quick start

New here? Follow the [guided setup, step by step][guide], with a picture of every page. In short:

On both servers, open **Apps & Plugins → Configuration → Signal K Edge Link** in the Signal K Admin UI (before Signal K 2.28: **Server → Plugin Config → Signal K Edge Link**) and follow the link **guided setup**.

1. **Receiving server:** choose **Receive data here** and save. Then enter the address at which the boat reaches this server. The page shows a pairing code.
2. **Sending server:** choose **I have a pairing code**, paste the code and press **Connect**.
3. **Check:** the sending server should say **Sending data**, the receiving server **Receiving data**. While the instruments are off, both say that there is no new data; that is normal. Otherwise the page says why and what to do.

The setup makes the encryption key, uses Advanced mode and turns the plugin on. More boats can use the same code. It contains the key, so treat it like a password.

### By hand

On each server, open the same page as for the guided setup.

The plugin is off after the install, and saving alone does not start it. The switch **Enabled** appears at the top of this page after the first save.

A fresh install shows one empty client card. Configure that card in the steps below rather than adding a second one. The last card cannot be removed, and an empty card fails validation when you save.

1. **Receiving server:** switch the initial card's type to server (or click **Add Server**, then remove the initial card). Set a name, the UDP port, the encryption key and protocol **Advanced**. Save, then turn on **Enabled**.
2. **Sending server:** use the initial client card. Set a name, the receiving server's address, the same UDP port, the same key and protocol **Advanced**. Save, then turn on **Enabled**.

Each Signal K server stores its own list of connections and starts every connection in it. The two lists for the steps above:

Receiving server (shore):

```json
{
  "connections": [
    {
      "name": "shore-server",
      "serverType": "server",
      "udpPort": 4446,
      "secretKey": "<key>",
      "protocolVersion": 3
    }
  ]
}
```

Sending server (boat):

```json
{
  "connections": [
    {
      "name": "vessel-client",
      "serverType": "client",
      "udpAddress": "shore.example.com",
      "udpPort": 4446,
      "secretKey": "<key>",
      "protocolVersion": 3
    }
  ]
}
```

Every setting, default and range is in [`docs/configuration-reference.md`]. Example files are in [`samples/`].

## Basic or Advanced?

| Mode         | Protocol | Use for                                  | Adds                                                                                 |
| ------------ | -------- | ---------------------------------------- | ------------------------------------------------------------------------------------ |
| **Advanced** | v3       | Any WAN link: cellular, satellite, Wi-Fi | Retransmission, congestion control, bonding, metadata, authenticated control packets |
| **Basic**    | v1       | Stable local links only                  | Lowest overhead; no delivery checks, no metadata                                     |

Use Advanced for new deployments. Both ends of a connection must use the same mode.

## Monitoring and management

![The dashboard of a server that receives data from three boats](docs/assets/edge-dashboard.png)

- **Dashboard:** `/signalk-edge-link/`, also under **Webapps → Signal K Edge Link** while the plugin is on, sets up connections and shows the state of each connection and what to do about a problem. See [`docs/web-ui.md`].
- **REST API and Prometheus:** under `/plugins/signalk-edge-link`, for example `GET /metrics` and `GET /prometheus`. See [`docs/api-reference.md`] and [`docs/metrics.md`].
- **CLI:** `edge-link-cli help` manages instances and bonding. Run it from the plugin directory (`~/.signalk/node_modules/signalk-edge-link`) as `npm run cli -- help` or `node lib/bin/edge-link-cli.js help`. An App Store install also links `~/.signalk/node_modules/.bin/edge-link-cli`; a source install does not. See [`docs/management-tools.md`].
- **Access control:** set `managementApiToken` (or `SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN`) to require a token on every route of this API. Signal K's own route `/plugins/signalk-edge-link/config`, which gives the keys, needs the security of Signal K instead. Send the token as `X-Edge-Link-Token: <token>` or `Authorization: Bearer <token>`.

## Security

- Every data packet is encrypted and authenticated with AES-256-GCM. In Advanced mode, every packet is authenticated as a whole and, except for bonding probes, bound to the client that it is from or for.
- Allow the UDP port only from addresses you trust where you can.
- Details, limits and hardening steps: [`docs/security.md`].

## Documentation map

| Document                            | Covers                                              |
| ----------------------------------- | --------------------------------------------------- |
| [`docs/guided-setup.md`][guide]     | The first connection, step by step with pictures    |
| [`docs/GUIDE.md`]                   | Setup of each topology, operation, upgrades         |
| [`docs/configuration-reference.md`] | Every setting, default and range                    |
| [`docs/web-ui.md`]                  | Configuration panel and dashboard, including relays |
| [`docs/troubleshooting.md`]         | Symptoms, causes and fixes                          |
| [`docs/security.md`]                | Encryption, keys and hardening                      |
| [`docs/bonding.md`]                 | Dual-link failover                                  |
| [`docs/congestion-control.md`]      | Rate control and tuning                             |
| [`docs/performance-tuning.md`]      | Tuning by hardware profile                          |
| [`docs/metrics.md`]                 | JSON and Prometheus metrics, alerts                 |
| [`docs/api-reference.md`]           | REST endpoints                                      |
| [`docs/management-tools.md`]        | Management token, web UI token, CLI                 |
| [`docs/protocol-v3.md`]             | How Basic and Advanced modes work                   |
| [`docs/protocol-v3-spec.md`]        | Wire format specification                           |
| [`docs/architecture-overview.md`]   | Code architecture and lifecycle                     |
| [`docs/release-checklist.md`]       | Steps before publishing a release                   |
| [`docs/README.md`]                  | Index of all documentation                          |

## Development

Build, test and lint commands: [`docs/GUIDE.md`][developer reference].

Legacy single-object configs still run: startup wraps them in a one-entry `connections[]` without rewriting the file. To convert the file, run `npm run migrate:config -- <input.json> [output.json]` from the plugin's directory (for example `~/.signalk/node_modules/signalk-edge-link`), with paths relative to it or absolute; without `output.json` it overwrites `input.json`, so give a separate output path to keep the original.

## License

MIT. See [LICENSE].

[by hand]: https://github.com/KEGustafsson/signalk-edge-link#by-hand
[LICENSE]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/LICENSE
[`docs/GUIDE.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/GUIDE.md
[developer reference]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/GUIDE.md#20-developer-reference
[`docs/README.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/README.md
[`docs/api-reference.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/api-reference.md
[`docs/architecture-overview.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/architecture-overview.md
[`docs/bonding.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/bonding.md
[`docs/configuration-reference.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/configuration-reference.md
[Fleet Sharing]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/configuration-reference.md#fleet-sharing-advancedv3-only
[`docs/congestion-control.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/congestion-control.md
[guide]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/guided-setup.md
[`docs/management-tools.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/management-tools.md
[`docs/metrics.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/metrics.md
[`docs/performance-tuning.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/performance-tuning.md
[`docs/protocol-v3-spec.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/protocol-v3-spec.md
[`docs/protocol-v3.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/protocol-v3.md
[`docs/release-checklist.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/release-checklist.md
[`docs/security.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/security.md
[`docs/troubleshooting.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/troubleshooting.md
[`docs/web-ui.md`]: https://github.com/KEGustafsson/signalk-edge-link/blob/main/docs/web-ui.md
[`samples/`]: https://github.com/KEGustafsson/signalk-edge-link/tree/main/samples
