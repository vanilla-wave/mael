// Match the initial canvas to the saved preference before the application paints.
(function () {
  let scheme;
  try { scheme = localStorage.getItem('listy:appearance'); } catch {}
  const dark = scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  document.documentElement.style.backgroundColor = dark ? '#191919' : '#fff';
})();
