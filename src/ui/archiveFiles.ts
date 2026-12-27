export async function saveBackup(name: string, json: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.download = name;
  link.href = url;
  document.body.appendChild(link);
  try { link.click(); } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

export function chooseBackup(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.oncancel = () => resolve(null);
    file.onchange = () => {
      const selected = file.files?.[0];
      if (!selected) return resolve(null);
      selected.text().then(resolve, reject);
    };
    file.click();
  });
}
