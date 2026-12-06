import { useCallback, useRef, useState } from 'react';

/**
 * One piece of React state that is also persisted to localStorage.
 *
 * Collapses the app's old `useState` + parallel storage-setter pattern (two
 * calls that must never drift apart) into a single setter that updates state
 * and storage together.
 *
 * `read`/`write` are held in a ref, so the returned setter is referentially
 * stable even when the caller passes fresh closures each render.
 */
export function usePersistentSetting<T>(
  read: () => T,
  write: (value: T) => void
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(read);
  const writeRef = useRef(write);
  writeRef.current = write;

  const set = useCallback((next: T) => {
    setValue(next);
    writeRef.current(next);
  }, []);

  return [value, set];
}