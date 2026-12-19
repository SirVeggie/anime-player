import { useEffect, useState } from "react";
import { ConfirmModal } from "./ConfirmModal";

export type ConfirmDialogOptions = {
  title: string;
  description: string;
  warning?: string;
  confirmLabel?: string;
  /** Red confirm button for destructive actions (default true). */
  danger?: boolean;
};

type PendingConfirm = ConfirmDialogOptions & { resolve: (confirmed: boolean) => void };

let pending: PendingConfirm | null = null;
const listeners = new Set<() => void>();

function setPending(next: PendingConfirm | null) {
  pending = next;
  for (const listener of listeners) listener();
}

/** In-app replacement for `window.confirm`; resolves true when the user confirms. */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  pending?.resolve(false);
  return new Promise((resolve) => setPending({ ...options, resolve }));
}

export function isConfirmDialogOpen(): boolean {
  return pending != null;
}

function settle(confirmed: boolean) {
  const current = pending;
  if (!current) return;
  setPending(null);
  current.resolve(confirmed);
}

/** Render once near the app root; shows dialogs requested through `confirmDialog`. */
export function ConfirmDialogHost() {
  const [current, setCurrent] = useState(pending);

  useEffect(() => {
    const listener = () => setCurrent(pending);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        settle(false);
      } else if (e.code === "Enter" || e.code === "NumpadEnter") {
        e.preventDefault();
        e.stopPropagation();
        settle(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [current]);

  if (!current) return null;
  return (
    <ConfirmModal
      title={current.title}
      description={current.description}
      warning={current.warning}
      confirmLabel={current.confirmLabel ?? "Confirm"}
      danger={current.danger ?? true}
      onConfirm={() => settle(true)}
      onClose={() => settle(false)}
    />
  );
}
