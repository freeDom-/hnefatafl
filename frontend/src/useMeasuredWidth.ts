import { useEffect, useRef, useState } from 'react';

/**
 * Measure an element's rendered width so SVG chart geometry can adapt to a
 * narrow card: tick text would otherwise render unreadably small when the
 * fixed viewBox is scaled down. Widths stay at `initial` until the first
 * measurement and are floored at `min`.
 */
export function useMeasuredWidth<T extends Element>(initial: number, min = 270) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(min, Math.round(entry.contentRect.width))),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [min]);
  return [ref, width] as const;
}
