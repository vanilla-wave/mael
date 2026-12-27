import storage from 'expo-sqlite/kv-store';

export function readSetting(key: string) {
  return storage.getItemSync(key);
}
export function writeSetting(key: string, value: string) {
  storage.setItemSync(key, value);
}
