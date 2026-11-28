import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

/** Wall clock that re-renders on each second boundary. Driven by timers so Playwright's clock can control it. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, 1000 - (Date.now() % 1000));
    };
    schedule();
    return () => clearTimeout(timer);
  }, []);
  return now;
}

const utc = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});

export function formatUtc(ms: number): string {
  const parts = Object.fromEntries(utc.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} UTC`;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? "undefined";
}

interface GatedButtonBaseProps {
  allowed: boolean;
  busy?: boolean;
  reasonId?: string;
  children: ReactNode;
  testId?: string;
  variant?: "primary" | "ghost" | "danger";
  label?: string;
}

export type GatedButtonProps = GatedButtonBaseProps & (
  | { type?: "button"; onPress: () => void }
  | { type: "submit"; onPress?: never }
);

/**
 * A button that stays focusable when locked so its reason text is announced. `aria-disabled`
 * keeps it in the tab order, while the handler refuses the action.
 */
export function GatedButton(props: GatedButtonProps) {
  const { allowed, busy = false, reasonId, children, testId, variant = "ghost", label } = props;
  const type = props.type ?? "button";
  const locked = !allowed || busy;
  return (
    <button
      type={type}
      className={`btn btn-${variant}`}
      data-testid={testId}
      aria-label={label}
      aria-disabled={locked}
      aria-busy={busy || undefined}
      aria-describedby={!allowed ? reasonId : undefined}
      onClick={(event) => {
        if (locked) {
          event.preventDefault();
          return;
        }
        if (props.type !== "submit") props.onPress();
      }}
    >
      {children}
    </button>
  );
}

interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  testId: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}

const supportsClosedBy = typeof HTMLDialogElement !== "undefined" && "closedBy" in HTMLDialogElement.prototype;

/** Native modal `<dialog>` opened with `showModal()`, with light dismiss and a fallback for browsers without `closedby`. */
export function ModalDialog({ open, onClose, title, testId, children, footer, wide = false }: ModalDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", "any");
    const closed = () => onCloseRef.current();
    const backdrop = (event: MouseEvent) => {
      if (supportsClosedBy || event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.bottom && rect.left <= event.clientX && event.clientX <= rect.right;
      if (!inside) dialog.close();
    };
    dialog.addEventListener("close", closed);
    dialog.addEventListener("click", backdrop);
    return () => {
      dialog.removeEventListener("close", closed);
      dialog.removeEventListener("click", backdrop);
    };
  }, []);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} className={`modal${wide ? " modal-wide" : ""}`} aria-labelledby={titleId} data-testid={testId}>
      <div className="modal-head">
        <h1 id={titleId}>{title}</h1>
        <form method="dialog">
          <button className="btn btn-icon" aria-label="Close dialog" data-testid={`${testId}-close`}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          </button>
        </form>
      </div>
      {open ? <div className="modal-body">{children}</div> : null}
      {open && footer ? <div className="modal-foot">{footer}</div> : null}
    </dialog>
  );
}

export function StatusPill({ tone, children, testId }: { tone: "cyan" | "emerald" | "amber" | "crimson" | "violet" | "muted"; children: ReactNode; testId?: string }) {
  return <span className={`pill pill-${tone}`} data-testid={testId}>{children}</span>;
}

/**
 * Explains what the active role may do. It always renders so a role switch swaps text in place
 * rather than inserting a row that pushes the view down.
 */
export function PermissionNote({ id, locked, lockedText, allowedText }: { id: string; locked: boolean; lockedText: ReactNode; allowedText: ReactNode }) {
  return (
    <p id={id} className={`perm-note${locked ? " is-locked" : ""}`} data-testid="permission-note" data-locked={locked}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        {locked
          ? <path d="M4.5 7V5a3.5 3.5 0 017 0v2M3.5 7h9v6.5h-9z" fill="none" stroke="currentColor" strokeWidth="1.4" />
          : <path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />}
      </svg>
      <span>{locked ? lockedText : allowedText}</span>
    </p>
  );
}
