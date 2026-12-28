import React, { useEffect, useId, useState } from "react";
import { useApi } from "../hooks/useApi";
import { copyText } from "../utils/clipboard";
import {
  addConnection,
  Connection,
  DEFAULT_PORT,
  freePort,
  hasCode,
  isServer,
  newKey,
  readConnections
} from "./connections";
import { decodePairingCode, encodePairingCode } from "./pairingCode";

interface FieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint: string;
}

function Field({ label, hint, ...input }: FieldProps) {
  const id = useId();
  return (
    <div className="form-group">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" aria-describedby={`${id}-hint`} {...input} />
      <small id={`${id}-hint`} className="help-text">
        {hint}
      </small>
    </div>
  );
}

function CodeArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <div className="form-group">
      <label htmlFor="pairing-code">Pairing code</label>
      <textarea id="pairing-code" rows={5} autoComplete="off" spellCheck={false} {...props} />
    </div>
  );
}

/** The code that sets up the other end of a connection. */
function PairingCode({ connection }: { connection: Connection }) {
  const [udpAddress, setUdpAddress] = useState("");
  const [[copied, result], setCopied] = useState(["", ""]);
  const receives = isServer(connection);
  const { name, udpPort, secretKey, stretchAsciiKey } = connection;
  const code = encodePairingCode({
    serverType: receives ? "client" : "server",
    name,
    udpAddress: udpAddress || undefined,
    udpPort,
    secretKey,
    stretchAsciiKey
  });
  return (
    <div className="panel">
      {receives && (
        <Field
          label="Address of this server, as the boat reaches it"
          hint={`Over the internet, this is your public address or host name, and your router must forward UDP port ${udpPort} to this server.`}
          value={udpAddress}
          onChange={(event) => setUdpAddress(event.target.value.trim())}
        />
      )}
      <CodeArea readOnly value={code} onFocus={(event) => event.target.select()} />
      <button
        type="button"
        className="btn btn-primary"
        onClick={async () =>
          setCopied([code, (await copyText(code)) ? "Copied." : "Select the code and copy it."])
        }
      >
        Copy code
      </button>{" "}
      <span role="status">{copied === code && result}</span>
      <p className="panel-note">
        On the other Signal K server, open <strong>Webapps → Signal K Edge Link</strong>, then{" "}
        <strong>Set up a connection</strong> and <strong>I have a pairing code</strong>, and paste
        it. {receives && "Several boats can use the same code."}
      </p>
      <p className="panel-note">
        <strong>Treat the code like a password.</strong> It contains the encryption key: whoever has
        it can join this connection.
      </p>
    </div>
  );
}

interface FormProps {
  start: Connection;
  /** The other end is not set up yet, and gets its port from here. */
  isFirst?: boolean;
  onSave: (connection: Connection) => void;
}

function ConnectionForm({ start, isFirst, onSave }: FormProps) {
  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const entries = { ...start, ...Object.fromEntries(new FormData(event.currentTarget)) };
    onSave({
      ...entries,
      udpPort: Number(entries.udpPort),
      protocolVersion: 3,
      // What the plugin measures about itself would be about 50 MB more a day.
      skipOwnData: !isServer(start) || undefined
    });
  };
  return (
    <form className="panel" onSubmit={save}>
      <Field
        name="name"
        label="Name of this connection"
        hint="Your own label for it."
        required
        maxLength={40}
        defaultValue={start.name ?? "Boat to shore"}
      />
      {!isServer(start) && (
        <Field
          name="udpAddress"
          label="Address of the server that receives"
          hint="Its host name or IPv4 address, such as shore.example.com, without http:// and port. It gets all data of this server. You can limit that afterwards under “What to send”."
          required
          pattern="[^\s:\/]+"
          defaultValue={start.udpAddress}
        />
      )}
      {isFirst && (
        <Field
          name="udpPort"
          label="UDP port"
          hint="Keep it, unless another connection or program on the server that receives uses it."
          type="number"
          required
          min={1024}
          max={65535}
          defaultValue={start.udpPort}
        />
      )}
      <button type="submit" className="btn btn-primary">
        {isFirst ? "Save and show the pairing code" : "Connect"}
      </button>
      <p className="panel-note">This also turns the plugin on, with all its connections.</p>
    </form>
  );
}

function CodeForm({ stored, onSave }: { stored: Connection[] } & Pick<FormProps, "onSave">) {
  const [text, setText] = useState("");
  const start = decodePairingCode(text);
  const isHere = stored.some((c) => c.secretKey === start?.secretKey);
  return (
    <>
      <div className="panel">
        <CodeArea value={text} onChange={(event) => setText(event.target.value)} />
        <span role="status">
          {!start
            ? text && "The code is not complete. Copy all of it, from EL1 to the = at the end."
            : isHere
              ? "This server has this connection already. Use the code on the other server, or change the connection on the settings page."
              : isServer(start)
                ? "This server will receive."
                : "This server will send."}
        </span>
      </div>
      {start && !isHere && <ConnectionForm key={text} start={start} onSave={onSave} />}
    </>
  );
}

const STEPS: Record<string, [title: string, text: string]> = {
  send: ["Send data from here", "This server is on the boat. The other one is not set up yet."],
  receive: ["Receive data here", "This server is ashore or in the cloud. Boats send to it."],
  code: ["I have a pairing code", "The other end is set up already."]
};

export function SetupPage({ step }: { step: string }) {
  const [stored, setStored] = useState<Connection[] | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState("");
  // The connection that was saved, or whose code was asked for.
  const [chosen, setChosen] = useState<Connection | null>(null);
  // Once, so that a second try after a lost answer is for the same connection.
  const [secretKey] = useState(newKey);
  const { request } = useApi();

  useEffect(() => {
    document.title = "Set up – Edge Link";
    readConnections(request).then(setStored, (err: Error) => setError(err.message));
  }, [request]);
  // Keyboard and screen reader users continue here, also when a code takes the place of the form.
  useEffect(() => document.querySelector<HTMLElement>("main h2")?.focus(), [chosen]);

  const save = async (connection: Connection) => {
    setIsSaving(true);
    setError("");
    try {
      await addConnection(request, connection);
      setChosen(connection);
    } catch (err: unknown) {
      setError((err as Error).message);
    }
    setIsSaving(false);
  };

  return (
    <>
      <a className="back-link" href={step === "choose" ? "./" : "#/setup"}>
        Back
      </a>
      <h2 className="page-title" tabIndex={-1}>
        {chosen && step !== "code" ? "Pairing code" : (STEPS[step]?.[0] ?? "Set up a connection")}
      </h2>
      {error && (
        <p className="notice" data-level="attention" role="alert">
          {error}
        </p>
      )}
      {chosen ? (
        <>
          <p className="page-intro">
            {step === "code" && "Saved. The plugin starts with it now. "}This server{" "}
            {isServer(chosen) ? "receives on" : `sends to ${chosen.udpAddress},`} UDP port{" "}
            {chosen.udpPort}.
          </p>
          {step !== "code" && <PairingCode connection={chosen} />}
          <p className="panel-note">
            <a className="btn" href="./">
              Show the connections
            </a>
          </p>
        </>
      ) : !stored ? (
        !error && <p>Loading…</p>
      ) : (
        <fieldset className="setup" disabled={isSaving}>
          {step === "code" ? (
            <CodeForm stored={stored} onSave={save} />
          ) : step in STEPS ? (
            <ConnectionForm
              start={
                step === "send"
                  ? { serverType: "client", udpPort: DEFAULT_PORT, secretKey }
                  : { serverType: "server", udpPort: freePort(stored), secretKey }
              }
              isFirst
              onSave={save}
            />
          ) : (
            <>
              <p className="page-intro">
                A connection has two ends: one Signal K server sends, another one receives. Set up
                one end here. It gives you a pairing code for the other one.
              </p>
              <ul className="connection-list">
                {Object.entries(STEPS).map(([id, [title, text]]) => (
                  <li key={id}>
                    <a href={`#/setup/${id}`}>
                      <span className="connection-list-name">{title}</span>
                      <span className="connection-list-role">{text}</span>
                    </a>
                  </li>
                ))}
              </ul>
              {stored.filter(hasCode).map((connection, index) => (
                <p key={index} className="panel-note">
                  <button type="button" className="btn" onClick={() => setChosen(connection)}>
                    Pairing code of “{connection.name}”, UDP port {connection.udpPort}
                  </button>
                </p>
              ))}
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
