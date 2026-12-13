import { createContext, useContext, useEffect } from 'react';

/** Lets a view name the page (the h1 and the browser tab) after what it shows, e.g. the project. */
export const PageTitle = createContext<(title: string | null) => void>(() => undefined);

export function usePageTitle(title: string | null): void {
  const set = useContext(PageTitle);
  useEffect(() => {
    set(title);
    return () => set(null);
  }, [title, set]);
}
