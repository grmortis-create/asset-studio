import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { cls } from "./ui";

// The messages you sent while the agent works. Sixteen of them used to take sixteen rows and push
// the chat off the screen. Now the one in work stays in view, the others sit in a short list that
// scrolls, and the list is as tall as you drag it - or folded away, which leaves one line.

const ROW = 30;             // one row with its gap
const DEFAULT_H = ROW * 3;
const H_KEY = "cc-sent-h", OPEN_KEY = "cc-sent-open";

/** Height and fold state, shared by the list and the grip on the composer's top edge. */
export function useSentList() {
  const [open, setOpenState] = useState(() => localStorage.getItem(OPEN_KEY) !== "0");
  const [height, setHeight] = useState(() => Number(localStorage.getItem(H_KEY)) || DEFAULT_H);
  const list = useRef<HTMLDivElement>(null);
  function setOpen(v: boolean) { setOpenState(v); localStorage.setItem(OPEN_KEY, v ? "1" : "0"); }

  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    // from what is on the screen, not from the stored height: a list with two rows is shorter
    // than its limit, and the first part of the drag would do nothing
    const startY = e.clientY, start = open ? list.current?.offsetHeight ?? 0 : 0;
    let h = height, shown = open;
    const move = (ev: PointerEvent) => {
      const want = start + (startY - ev.clientY);
      shown = want >= ROW / 2;                       // dragged shut = folded
      if (shown) h = Math.max(ROW, Math.min(Math.round(window.innerHeight * 0.5), want));
      setOpenState(shown); setHeight(h);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!shown) h = height;                        // folded: it opens again as tall as it was
      setHeight(h); localStorage.setItem(H_KEY, String(h)); setOpen(shown);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
  return { open, setOpen, height, list, startResize };
}

const firstLine = (t: string) => t.split("\n")[0];
const row = "flex items-center gap-1.5 text-xs bg-panel2/60 border border-line rounded px-2 py-1";

export default function SentMessages({ items, state }: {
  items: { full: string }[]; state: ReturnType<typeof useSentList>;
}) {
  const { open, setOpen, height, list } = state;
  const rest = items.slice(1);
  // a new message lands at the bottom, so that is where the list looks
  useLayoutEffect(() => {
    if (open && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [items.length, open, list]);
  if (!items.length) return null;

  return (
    <div className="mb-2" data-sent-messages>
      <div className={row}>
        <Loader2 size={11} className="text-brand shrink-0 animate-spin" />
        <span className="truncate flex-1 text-text/80" title={items[0].full}>{firstLine(items[0].full)}</span>
        <span className="text-[10px] text-muted/60 shrink-0">working…</span>
        {rest.length > 0 && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
            title={open ? "Show one line only" : "Show the other messages you sent"}
            className="shrink-0 inline-flex items-center gap-1 rounded px-1.5 text-[10px] text-muted hover:text-text hover:bg-line">
            {rest.length} more
            <ChevronDown size={11} className={cls("transition-transform", !open && "-rotate-90")} />
          </button>
        )}
      </div>
      {open && rest.length > 0 && (
        <div ref={list} className="overflow-y-auto overscroll-contain" style={{ maxHeight: height }}>
          {rest.map((q, i) => (
            <div key={i} className={cls(row, "mt-1")}>
              <Check size={11} className="text-ok shrink-0" />
              <span className="truncate flex-1 text-text/80" title={q.full}>{firstLine(q.full)}</span>
              <span className="text-[10px] text-muted/60 shrink-0">sent · Claude picks this up next</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
