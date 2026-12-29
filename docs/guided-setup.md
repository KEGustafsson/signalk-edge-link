# Guided setup, step by step

This guide connects two Signal K servers for the first time: a boat that sends its data, and a server ashore or in the cloud that receives it. You set up the receiving server first. It gives you a pairing code, and with this code you set up the boat.

The pictures are from Signal K 2.38. The orange frames are added: they mark what to click or fill in.

## Before you start

- Both servers have the plugin in version 5.1.0 or later. If not, [install](../README.md#install) or update it.
- You can log in to both servers as an administrator.
- You know the address at which the boat reaches the receiving server. In the same network, this is its local address, such as `192.168.1.20`. Over the internet, this is its public IPv4 address or host name. Behind a mobile or satellite connection, there is often no public address: then the receiving server has to be elsewhere, for example in the cloud.
- UDP port 4446, or another one that you choose in step 3, is open at the receiving server: in its [firewall](security.md#firewall-hardening), and for a server in the cloud also in that of the provider. Over the internet, the router there must also forward this port to the server; many routers call this port forwarding. The boat needs no open port and no public address.

## On the receiving server

### 1. Open the guided setup

In the Signal K Admin UI, open **Apps & Plugins → Configuration**, choose **Signal K Edge Link** and follow the link **guided setup**. Before Signal K 2.28, this page is under **Server → Plugin Config**.

<img src="assets/guided-setup/1-open.png" width="900" alt="The menu Configuration, the plugin in the list and the link to the guided setup">

### 2. Choose "Receive data here"

This server gets the data of the boat.

<img src="assets/guided-setup/2-receive.png" width="640" alt="The start page of the setup with Receive data here marked">

### 3. Save

Keep the name or enter your own. Keep the UDP port, unless another connection or program on this server uses it. Then press **Save and show the pairing code**. This also turns the plugin on.

<img src="assets/guided-setup/3-save.png" width="640" alt="The form with the name and the UDP port of the connection">

### 4. Copy the pairing code

Enter the address at which the boat reaches this server. The code then contains it. Press **Copy code**.

<img src="assets/guided-setup/4-code.png" width="640" alt="The address of the server, the pairing code and the button Copy code">

The code also contains the encryption key. Bring it to the boat in a way that you would use for a password: see [Pairing codes](security.md#pairing-codes).

## On the boat

### 5. Choose "I have a pairing code"

Open the guided setup on the boat, in the same way as in step 1. Then choose **I have a pairing code**.

<img src="assets/guided-setup/5-boat.png" width="640" alt="The start page of the setup with I have a pairing code marked">

### 6. Paste the code and connect

Paste the code. The page then shows the name and the address from it. If you left out the address in step 4, enter it here. Press **Connect**. This also turns the plugin on.

<img src="assets/guided-setup/6-connect.png" width="640" alt="The pasted code, the name, the address and the button Connect">

The page says **Saved. The plugin starts now.** Press **Show the connections**.

## Check the result

### 7. Look at both ends

The boat says **Connecting to the other end** for some seconds, then **Sending data**:

<img src="assets/guided-setup/7-sending.png" width="640" alt="The connection on the boat with the status Sending data">

On the receiving server, press **Show the connections**, too, or open **Webapps → Signal K Edge Link**. It says **Receiving data**:

<img src="assets/guided-setup/7-receiving.png" width="640" alt="The connection on the receiving server with the status Receiving data">

### 8. Find the data of the boat

On the receiving server, open **Data → Browser**, in older versions **Data Browser**. In the list at the top left, choose the boat. It is listed with its MMSI or UUID, such as `vessels.urn:mrn:imo:mmsi:230123456`.

<img src="assets/guided-setup/8-data.png" width="900" alt="The data browser of the receiving server with the values of the boat">

## If it does not work

The page of the connection says what is wrong and what to do. After a first setup, look for these messages:

| Where            | Message                                  | What to do                                                                                                                                         |
| ---------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boat             | **No answer from the other end**         | Check the address. Check that the router at the receiving server forwards the port, for UDP and not only for TCP, and that the firewall allows it. |
| Boat             | **The server's address cannot be found** | Check the spelling of the address, and that the boat is online.                                                                                    |
| Boat             | **There is no data to send yet**         | This is normal while the instruments are off. If they are on, check in the data browser of the boat that their values arrive.                      |
| Receiving server | **Waiting for the first data**           | Nothing has arrived from the boat yet. Look at the connection on the boat.                                                                         |

To correct the address, open the settings page of the plugin on the boat, as in step 1. Change **Server Address** at the top of the card of the connection and press **Save Changes**.

More messages are in [troubleshooting.md](troubleshooting.md).

## After that

- **Another boat:** on the receiving server, open the guided setup and choose **Show a pairing code again**. Press the button with the name of the connection, enter the address again and copy the code. On the other boat, go on with step 5.
- **Send less data:** at first, the boat sends all data of its Signal K server. You can limit it there, on the page **What to send** of the connection.
- **Change or remove a connection:** use the settings page of the plugin. The only connection cannot be removed there: turn off **Enabled** at the top of the page instead.
- **Start on the boat instead:** choose **Send data from here** there. The page asks for the address of the receiving server, then it shows a code. On the receiving server, choose **I have a pairing code**.
- **Other setups:** the operations guide describes [two links with failover](GUIDE.md#11-topology-bonding), [relays](GUIDE.md#12-topology-relay-chain) and [data between boats](GUIDE.md#13-topology-fleet-sharing).
