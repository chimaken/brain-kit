import type { Ref } from "react";

/** Assigns a callback or object ref without mutating a prop value inline in render analysis. */
export function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}
