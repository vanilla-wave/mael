export function readSetting(key: string) {
  return window.localStorage.getItem(key);
}
export function writeSetting(key: string, value: string) {
  window.localStorage.setItem(key, value);
}
