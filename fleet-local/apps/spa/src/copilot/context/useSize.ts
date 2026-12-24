/**
 * The container width, for charts that lay themselves out in pixels.
 *
 * A squarified treemap cannot be expressed as a percentage-based flex, and a `viewBox` scaled to fit
 * would shrink the label type inside it — which breaks the 12px floor the app's own token scale sets
 * and makes the tile text disagree with the table text next to it. So the box is measured and the
 * geometry is computed at the size it will actually be drawn.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';

export interface Size {
  width: number;
  height: number;
}

export function useSize<T extends HTMLElement>(): [RefObject<T | null>, Size] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      // Rounding to integers keeps a sub-pixel width change from re-running the treemap on a
      // scroll-driven repaint.
      const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => measure();
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return [ref, size];
}
