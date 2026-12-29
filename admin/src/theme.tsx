import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemeMode = 'light' | 'dark';
interface ThemeApi { theme: ThemeMode; setTheme: (theme: ThemeMode) => void; toggleTheme: () => void }
const STORAGE_KEY = 'ai_gateway_theme';
const ThemeContext = createContext<ThemeApi>({ theme: 'dark', setTheme: () => undefined, toggleTheme: () => undefined });
export function useTheme(): ThemeApi { return useContext(ThemeContext); }

function initialTheme(): ThemeMode {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

/**
 * Single source of truth for colour mode. Every colour lives in CSS custom
 * property sets keyed by html[data-theme], so components never hardcode a
 * palette and new surfaces automatically follow both themes.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>(initialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    localStorage.setItem(STORAGE_KEY, theme);
  }, [theme]);
  const setTheme = useCallback((next: ThemeMode) => setThemeState(next), []);
  const toggleTheme = useCallback(() => setThemeState((current) => current === 'dark' ? 'light' : 'dark'), []);
  const value = useMemo(() => ({ theme, setTheme, toggleTheme }), [theme, setTheme, toggleTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export interface ChartPalette {
  text: string; muted: string; faint: string; grid: string; bg: string; tooltipBg: string; border: string;
  accent: string; cyan: string; green: string; yellow: string; purple: string; red: string; orange: string; blue: string;
  series: string[];
}

/** Canvas charts cannot read CSS variables, so their palette is exported from the same theme module. */
export function chartPalette(mode: ThemeMode): ChartPalette {
  if (mode === 'light') {
    return {
      text: '#1f1f1f', muted: '#616161', faint: '#8a8a8a', grid: '#e1e1e1', bg: '#ffffff', tooltipBg: '#ffffff', border: '#cecece',
      accent: '#007acc', cyan: '#007acc', green: '#0e8a6d', yellow: '#bf8803', purple: '#8250df', red: '#cd3131', orange: '#d75f00', blue: '#006ab1',
      series: ['#007acc', '#0e8a6d', '#bf8803', '#8250df', '#d75f00', '#c72e8c', '#2f9e44', '#6c757d'],
    };
  }
  return {
    text: '#d4d4d4', muted: '#9d9d9d', faint: '#6e7681', grid: '#3c3c3c', bg: '#252526', tooltipBg: '#252526', border: '#4b4b4b',
    accent: '#007acc', cyan: '#569cd6', green: '#4ec9b0', yellow: '#dcdcaa', purple: '#c586c0', red: '#f48771', orange: '#ce9178', blue: '#4fc1ff',
    series: ['#569cd6', '#4ec9b0', '#dcdcaa', '#c586c0', '#ce9178', '#f48771', '#4fc1ff', '#9cdcfe'],
  };
}
