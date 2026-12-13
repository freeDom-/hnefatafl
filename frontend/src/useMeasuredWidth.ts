import { useCallback, useState } from 'react';

/**
 * Measure an element's rendered width so SVG chart geometry can adapt to a
 * narrow card: tick text would otherwise render unreadably small when the
 * fixed viewBox is scaled down. Widths stay at `initial` until the first
 * measurement and are floored at `min`.
 */
export function useMeasuredWidth<T extends Element>(initial: number, min = 270) {
  const [width, setWidth] = useState(initial);
  // React 19 runs the callback ref cleanup on replacement, removal and unmount.
  const ref = useCallback(
    (node: T | null) => {
      if (!node || typeof ResizeObserver === 'undefined') return;
      let active = true;
      const observer = new ResizeObserver(([entry]) => {
        if (active && entry?.target === node) {
          setWidth(Math.max(min, Math.round(entry.contentRect.width)));
        }
      });
      observer.observe(node);
      return () => {
        active = false;
        observer.disconnect();
      };
    },
    [min],
  );
  return [ref, width] as const;
}
