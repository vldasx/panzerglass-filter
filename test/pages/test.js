const log = (src, text) => {
  const el = document.getElementById('log');
  el.textContent += `[${src}] ${text.replace(/\n/g, '⏎')}\n`;
};

// 1. trusted Enter only
const chat = document.getElementById('chat');
chat.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!e.isTrusted) return;
    if (chat.value.trim()) { log('chat', chat.value); chat.value = ''; }
  }
});

// 2. contenteditable: own paste handling (like ProseMirror), any Enter sends
const ce = document.getElementById('ce');
ce.addEventListener('paste', (e) => {
  e.preventDefault();
  const t = e.clipboardData.getData('text/plain');
  const sel = getSelection();
  if (sel.rangeCount) { const r = sel.getRangeAt(0); r.deleteContents(); r.insertNode(document.createTextNode(t)); }
});
ce.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (ce.innerText.trim()) { log('contenteditable', ce.innerText); ce.textContent = ''; }
  }
});

// 3. form
document.getElementById('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const i = document.getElementById('forminput');
  if (i.value.trim()) { log('form', i.value); i.value = ''; }
});

// 4. button only
document.getElementById('sendbtn').addEventListener('click', () => {
  const a = document.getElementById('btnarea');
  if (a.value.trim()) { log('button', a.value); a.value = ''; }
});

// 6. re-render
document.getElementById('rerender').addEventListener('click', () => {
  document.getElementById('rr').innerHTML = '<textarea id="rrarea"></textarea>';
  log('rerender', 'textarea replaced');
});

// relay logs from the nested frame
window.addEventListener('message', (e) => { if (e.data && e.data.testLog) log('iframe', e.data.testLog); });

// 8. slow editor: applies a paste only after 1.5 s (ChatGPT with a long text over earlier content)
const slow = document.getElementById('slow');
slow.addEventListener('paste', (e) => {
  e.preventDefault();
  const t = e.clipboardData.getData('text/plain');
  setTimeout(() => { slow.textContent = t; }, 1500);
});
