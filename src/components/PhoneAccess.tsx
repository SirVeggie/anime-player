import "./PhoneAccess.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  phoneConnectRelay,
  phoneCreatePairing,
  phoneDisconnectRelay,
  phoneGetState,
  phoneRemoveDevice,
  phoneSetDeviceManage,
  phoneSetEnabled,
} from "../api";
import type { LibraryState, PhoneDevice, PhonePairing, PhoneState } from "../types";
import { errorMessage } from "../utils";
import { confirmDialog } from "./ConfirmDialogHost";
import { CustomCheckbox } from "./CustomCheckbox";
import type { Toast } from "./ToastStack";

const ON_WINDOWS = navigator.userAgent.includes("Windows");
const PAIRING_MS = 10 * 60 * 1000;
/** Light modules around a QR code, needed to read it. */
const QUIET = 4;

export function PhoneAccess(props: {
  library: LibraryState;
  onKeepRunning: () => Promise<void>;
  onToast: (kind: Toast["kind"], message: string) => void;
}) {
  const { library, onKeepRunning, onToast } = props;
  const [state, setState] = useState<PhoneState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState("");
  const [pairing, setPairing] = useState<PhonePairing | null>(null);
  const known = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    try {
      setState(await phoneGetState());
      setFailure(null);
    } catch (e) {
      setFailure(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unlisten = listen("phone://changed", () => void refresh());
    return () => void unlisten.then((stop) => stop());
  }, [refresh]);

  // The code is used up once a phone has paired with it.
  useEffect(() => {
    if (!pairing || !state) return;
    const added = state.devices.find((device) => !known.current.has(device.id));
    if (!added && state.on) return;
    setPairing(null);
    if (added) onToast("success", `${added.name} is paired.`);
  }, [onToast, pairing, state]);

  const closePairing = useCallback(() => setPairing(null), []);

  const run = async (action: () => Promise<PhoneState | void>) => {
    setBusy(true);
    try {
      const next = await action();
      if (next) setState(next);
      return true;
    } catch (e) {
      onToast("error", errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const pair = () =>
    run(async () => {
      known.current = new Set(state?.devices.map((device) => device.id));
      setPairing(await phoneCreatePairing());
    });

  const connect = async () => {
    if (await run(() => phoneConnectRelay(invite))) setInvite("");
  };

  const disconnect = async () => {
    const confirmed = await confirmDialog({
      title: "Disconnect from the server?",
      description: "Phones can then only reach this PC on the same network.",
      warning: "You need a new invite to connect again.",
      confirmLabel: "Disconnect",
    });
    if (confirmed) void run(phoneDisconnectRelay);
  };

  const remove = async (device: PhoneDevice) => {
    const confirmed = await confirmDialog({
      title: `Remove ${device.name}?`,
      description: "It can no longer reach this PC. Episodes already on the phone stay there.",
      confirmLabel: "Remove",
    });
    if (confirmed) void run(() => phoneRemoveDevice(device.id));
  };

  const on = state?.on ?? false;
  const relay = state?.relay ?? "off";
  const devices = state?.devices ?? [];
  const error = failure ?? state?.error;

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>Phone access</h2>
        <span className="muted">{state ? summary(state) : ""}</span>
      </div>
      <p className="muted">Watch and download this PC's library in Kinokoi on your Android phone.</p>
      {error ? <p className="error">{error}</p> : null}
      <div className="settings-item settings-item--stacked">
        <CustomCheckbox
          checked={on}
          disabled={busy || !state}
          onChange={(enabled) => void run(() => phoneSetEnabled(enabled))}
          label="Let paired phones use this library"
          tooltip="Only phones you pair here can connect. Turning this off disconnects them right away, and they work again when you turn it back on."
        />
      </div>
      {ON_WINDOWS ? (
        <p className="muted">
          Windows may ask whether Kinokoi can use the network. Allow private networks, or phones can't connect.
        </p>
      ) : null}

      {on && !(library.close_into_tray && library.launch_at_startup) ? (
        <div className="settings-item phone-hint">
          <p>
            Phones can only connect while Kinokoi is running. It can start when you sign in and stay in the tray when
            you close the window.
          </p>
          <button type="button" onClick={() => void run(onKeepRunning)} disabled={busy}>
            Keep it running
          </button>
        </div>
      ) : null}

      {on ? (
        <>
          <h3 className="phone-heading">Connection</h3>
          <div className="settings-list">
            <div className="settings-item">
              <div className="phone-text">
                <strong>On this network</strong>
                <p className="muted">
                  {state?.addresses.length
                    ? `Phones on the same network can connect. Address: ${state.addresses.join(", ")}`
                    : "This PC isn't connected to a network."}
                </p>
              </div>
            </div>
            <div className="settings-item phone-relay">
              <div className="phone-text">
                <strong>From anywhere</strong>
                <p className="muted">{RELAY_TEXT[relay]}</p>
              </div>
              {relay === "off" || relay === "rejected" ? (
                <form
                  className="form-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void connect();
                  }}
                >
                  <input
                    type="text"
                    value={invite}
                    onChange={(e) => setInvite(e.currentTarget.value)}
                    placeholder="Invite link or code..."
                    aria-label="Invite link or code"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button type="submit" disabled={busy || !invite.trim()}>
                    Connect
                  </button>
                </form>
              ) : (
                <button type="button" onClick={() => void disconnect()} disabled={busy}>
                  Disconnect
                </button>
              )}
            </div>
          </div>
        </>
      ) : null}

      {on || devices.length > 0 ? (
        <>
          <div className="phone-heading">
            <h3>Paired phones</h3>
            {on ? (
              <button type="button" className="button-primary" onClick={() => void pair()} disabled={busy}>
                Pair a phone
              </button>
            ) : null}
          </div>
          <div className="settings-list">
            {devices.map((device) => (
              <div className="settings-item" key={device.id}>
                <div className="phone-text">
                  <strong>{device.name}</strong>
                  <p className="muted">{lastSeen(device.lastSeenAt)}</p>
                </div>
                <div className="settings-actions phone-device-actions">
                  <CustomCheckbox
                    checked={device.manage}
                    disabled={busy}
                    onChange={(manage) => void run(() => phoneSetDeviceManage(device.id, manage))}
                    label="Can manage files on this PC"
                  />
                  <button type="button" onClick={() => void remove(device)} disabled={busy}>
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
          <p className="muted">
            {devices.length > 0
              ? "A phone that can manage files may move a series' videos to this PC's trash and start opening/ending detection. Other phones can only watch and download."
              : "No phones paired yet."}
          </p>
        </>
      ) : null}

      {pairing ? <PairModal pairing={pairing} onClose={closePairing} onRenew={() => void pair()} /> : null}
    </section>
  );
}

function PairModal(props: { pairing: PhonePairing; onClose: () => void; onRenew: () => void }) {
  const { pairing, onClose, onRenew } = props;
  const [expired, setExpired] = useState(false);
  const [copyLabel, setCopyLabel] = useState("Copy link");
  const linkRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setExpired(false);
    setCopyLabel("Copy link");
    const timer = window.setTimeout(() => setExpired(true), PAIRING_MS);
    return () => window.clearTimeout(timer);
  }, [pairing]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.code !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const copy = () => {
    // Selecting it first leaves Ctrl+C as a way out if copying is blocked.
    linkRef.current?.focus();
    linkRef.current?.select();
    setCopyLabel(document.execCommand("copy") ? "Copied" : "Press Ctrl+C");
  };

  const side = pairing.size + QUIET * 2;
  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="modal phone-pair-modal" role="dialog" aria-modal="true" aria-labelledby="phone-pair-title">
        <div className="modal-heading">
          <div>
            <h2 id="phone-pair-title">Pair a phone</h2>
            <p className="muted">
              {expired
                ? "This code has expired."
                : "Scan this with the phone's camera, or open the link on the phone. It works once, for 10 minutes. Only share it with someone who may use your library."}
            </p>
          </div>
        </div>
        {expired ? null : (
          <>
            <svg
              className="phone-qr"
              viewBox={`${-QUIET} ${-QUIET} ${side} ${side}`}
              shapeRendering="crispEdges"
              role="img"
              aria-label="Pairing QR code"
            >
              <rect x={-QUIET} y={-QUIET} width={side} height={side} fill="#fff" />
              <path d={pairing.path} fill="#000" />
            </svg>
            <div className="form-row">
              <input ref={linkRef} type="text" readOnly value={pairing.link} aria-label="Pairing link" />
              <button type="button" onClick={copy}>
                {copyLabel}
              </button>
            </div>
          </>
        )}
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          {expired ? (
            <button type="button" className="button-primary" onClick={onRenew}>
              New code
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

const RELAY_TEXT: Record<PhoneState["relay"], string> = {
  off: "Phones only work on this network. To use them anywhere, open an invite link on this PC or paste it here.",
  connecting: "Connecting to the server…",
  connected: "Phones can connect from any network. Phones you paired earlier switch over the next time they connect at home.",
  unreachable: "The server can't be reached right now. Kinokoi keeps trying. Phones on this network still work.",
  rejected: "The server no longer accepts this PC. Ask for a new invite and paste it here.",
};

function summary({ on, relay }: PhoneState): string {
  if (!on) return "Off";
  return relay === "connected" ? "From anywhere" : "On this network";
}

function lastSeen(seconds: number | null): string {
  if (seconds == null) return "Not seen yet";
  const minutes = Math.floor((Date.now() / 1000 - seconds) / 60);
  if (minutes < 2) return "Last seen just now";
  if (minutes < 60) return `Last seen ${minutes} minutes ago`;
  return `Last seen ${new Date(seconds * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
}
