import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useColorScheme } from 'react-native';
import * as SystemUI from 'expo-system-ui';
import { readSetting, writeSetting } from './preferencesStore';
import { isWeb, ThemeContext, themes } from './theme';

export type Scheme = 'light' | 'dark' | 'system';
const schemeKey = 'listy:appearance';
const nameKey = 'listy:workspace-name';
const initialName = 'Мои заметки';
function read(key: string) {
  try { return readSetting(key); } catch { return null; }
}
function schemeFrom(value: string | null): Scheme {
  return value === 'dark' || value === 'light' ? value : 'system';
}
const nameFrom = (value: string | null) => value?.trim().slice(0, 64) || initialName;

type Preferences = {
  scheme: Scheme;
  workspaceName: string;
  setScheme(value: Scheme): boolean;
  rename(value: string): boolean;
};

const PreferencesContext = createContext<Preferences | null>(null);
export function usePreferences() {
  const prefs = useContext(PreferencesContext);
  if (!prefs) throw new Error('PreferencesProvider missing');
  return prefs;
}

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const [scheme, applyScheme] = useState(() => schemeFrom(read(schemeKey)));
  const [workspaceName, setName] = useState(() => nameFrom(read(nameKey)));
  const system = useColorScheme();
  const theme = themes[(scheme === 'system' ? system : scheme) === 'dark' ? 'dark' : 'light'];

  const setScheme = useCallback((value: Scheme) => {
    applyScheme(value);
    try { writeSetting(schemeKey, value); return true; } catch { return false; }
  }, []);
  const rename = useCallback((name: string) => {
    if (!name.trim()) return false;
    const value = nameFrom(name);
    try { writeSetting(nameKey, value); } catch { return false; }
    setName(value);
    return true;
  }, []);

  useEffect(() => {
    if (!isWeb) return;
    const sync = ({ key, newValue }: StorageEvent) => {
      if (!key || key === nameKey) setName(nameFrom(newValue));
      if (!key || key === schemeKey) applyScheme(schemeFrom(newValue));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useLayoutEffect(() => {
    const bg = theme.color.canvas;
    if (!isWeb) {
      void SystemUI.setBackgroundColorAsync(bg).catch(() => {});
      return;
    }
    document.documentElement.style.colorScheme = theme.dark ? 'dark' : 'light';
    document.documentElement.style.backgroundColor = bg;
    document.body.style.backgroundColor = bg;
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', bg);
  }, [theme]);
  const preferences = useMemo(() => ({ scheme, workspaceName, setScheme, rename }),
    [scheme, workspaceName, setScheme, rename]);
  return (
    <PreferencesContext.Provider value={preferences}>
      <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
    </PreferencesContext.Provider>
  );
}
