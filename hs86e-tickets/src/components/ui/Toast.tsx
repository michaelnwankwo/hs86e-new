"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { CheckCircle2, Info, X, XCircle } from "lucide-react";

export type ToastTone = "info" | "success" | "error";

export type ToastOptions = {
  tone?: ToastTone;
  durationMs?: number;
};

type ToastItem = {
  id: number;
  message: string;
  tone: ToastTone;
  durationMs: number;
};

/** Verified / success and failed / error notices stay up for 7 seconds. */
export const TOAST_SUCCESS_MS = 7_000;
export const TOAST_ERROR_MS = 7_000;
export const TOAST_INFO_MS = 3_500;

const MAX_TOASTS = 4;
const SWIPE_DISMISS_PX = 64;

type ToastFn = (message: string, options?: ToastOptions) => void;

const ToastCtx = createContext<ToastFn>(() => undefined);

export function useToast() {
  return useContext(ToastCtx);
}

const TONE_STYLES: Record<ToastTone, string> = {
  info: "border-[#D4AF37]/40 bg-[#161B22]/95 text-[#F8FAFC]",
  success: "border-emerald-400/50 bg-[#0F1F19]/95 text-emerald-50",
  error: "border-[#C4453C]/60 bg-[#201214]/95 text-rose-50",
};

const TONE_ICON_STYLES: Record<ToastTone, string> = {
  info: "text-[#D4AF37]",
  success: "text-emerald-300",
  error: "text-[#F08A80]",
};

function ToastCard({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: (id: number) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const startRef = useRef({ x: 0, y: 0, pointerId: -1, horizontal: false });

  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), toast.durationMs);
    return () => window.clearTimeout(timer);
  }, [onDismiss, toast.durationMs, toast.id]);

  const finishDrag = useCallback(
    (cancelled = false) => {
      setDragging(false);
      if (!cancelled && Math.abs(offset) >= SWIPE_DISMISS_PX) {
        onDismiss(toast.id);
        return;
      }
      setOffset(0);
    },
    [offset, onDismiss, toast.id],
  );

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest("button")) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    startRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      horizontal: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dragging || startRef.current.pointerId !== event.pointerId) return;
    const dx = event.clientX - startRef.current.x;
    const dy = event.clientY - startRef.current.y;
    if (!startRef.current.horizontal) {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (absY > 12 && absY > absX) {
        finishDrag(true);
        return;
      }
      if (absX < 8 || absX < absY) return;
      startRef.current.horizontal = true;
    }
    setOffset(dx);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (startRef.current.pointerId !== event.pointerId) return;
    finishDrag(false);
  }

  function onPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    if (startRef.current.pointerId === event.pointerId) finishDrag(true);
  }

  const Icon = toast.tone === "success" ? CheckCircle2 : toast.tone === "error" ? XCircle : Info;

  return (
    <div
      role={toast.tone === "error" ? "alert" : "status"}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      style={{
        transform: `translateX(${offset}px)`,
        opacity: dragging ? Math.max(0.35, 1 - Math.abs(offset) / 240) : 1,
        touchAction: "pan-y",
      }}
      className={`hs-toast pointer-events-auto flex max-w-[min(24rem,calc(100vw-2rem))] select-none items-start gap-2.5 rounded-2xl border px-3.5 py-2.5 text-sm shadow-gold backdrop-blur transition-[opacity] ${TONE_STYLES[toast.tone]}`}
    >
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${TONE_ICON_STYLES[toast.tone]}`} aria-hidden />
      <span className="min-w-0 flex-1 break-words leading-snug">{toast.message}</span>
      <button
        type="button"
        onClick={() => onDismiss(toast.id)}
        aria-label="Dismiss notification"
        className="-mr-1 -mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
      >
        <X className="h-4 w-4" aria-hidden />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((row) => row.id !== id));
  }, []);

  const push = useCallback<ToastFn>((message, options) => {
    const tone = options?.tone ?? "info";
    const defaultDuration =
      tone === "success" ? TOAST_SUCCESS_MS : tone === "error" ? TOAST_ERROR_MS : TOAST_INFO_MS;
    const durationMs =
      typeof options?.durationMs === "number" && options.durationMs > 0
        ? options.durationMs
        : defaultDuration;
    const id = Date.now() + Math.random();
    setToasts((current) => [
      ...current.slice(-(MAX_TOASTS - 1)),
      { id, message, tone, durationMs },
    ]);
  }, []);

  const value = useMemo(() => push, [push]);

  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-28 z-[80] flex flex-col items-center gap-2 px-4 sm:bottom-32"
        aria-live="polite"
        aria-atomic="false"
      >
        {toasts.map((toast) => (
          <ToastCard key={toast.id} toast={toast} onDismiss={dismiss} />
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
