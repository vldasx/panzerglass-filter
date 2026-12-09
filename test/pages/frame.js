const t = document.getElementById('inner');
t.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (t.value.trim()) { parent.postMessage({ testLog: t.value }, '*'); t.value = ''; }
  }
});
