import { File, Paths } from 'expo-file-system';
import { getDocumentAsync } from 'expo-document-picker';
import { isAvailableAsync, shareAsync } from 'expo-sharing';

export async function saveBackup(name: string, json: string): Promise<void> {
  if (!await isAvailableAsync()) throw new Error('No file destinations available');
  const file = new File(Paths.cache, name);
  file.create({ overwrite: true });
  file.write(json);
  await shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json', dialogTitle: 'Сохранить архив заметок' });
}

export async function chooseBackup(): Promise<string | null> {
  const result = await getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true });
  if (result.canceled) return null;
  return new File(result.assets[0].uri).text();
}
