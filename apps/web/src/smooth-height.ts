/**
 * An element that grows or shrinks to its new content instead of jumping to it, and moves what is
 * below it as smoothly. CSS cannot do it yet: it does not animate between two automatic heights.
 */
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

/** As long as the new content takes to come up (styles.css, .numbers). */
const MOVE_MS = 400;

/** `content` names what is inside: with another name the element moves to its new height. */
export function useSmoothHeight(content: string): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  /** The height on the screen, in the middle of a move too. */
  const seen = useRef<number | null>(null);
  const move = useRef<Animation | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const sizes = new ResizeObserver(() => {
      seen.current = element.getBoundingClientRect().height;
    });
    sizes.observe(element);
    return () => sizes.disconnect();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `content` says when, not what
  useLayoutEffect(() => {
    const element = ref.current;
    const from = seen.current;
    if (!element || from === null) return;
    move.current?.cancel(); // its own height is measured, not the one it is moving through
    const to = element.getBoundingClientRect().height;
    if (Math.abs(to - from) < 1 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    move.current = element.animate(
      { height: [`${from}px`, `${to}px`], overflowY: ["clip", "clip"] },
      { duration: MOVE_MS, easing: "ease-out" },
    );
  }, [content]);

  return ref;
}
