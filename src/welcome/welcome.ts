// Page opened once after installing (Chrome, Edge, Opera): how to pin the icon, where the pane shows up,
// and the progress of the model download that started in the background (DECISIONS E29).
import type { ToBackground, ToGlass } from '../shared/messages.ts';
import type { EngineStatus } from '../shared/types.ts';

const bg = <T>(m: ToBackground) => chrome.runtime.sendMessage(m) as Promise<T>;
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const text = $('modelText'), bar = $('modelBar'), fill = $('modelFill'), retry = $('retry') as HTMLButtonElement;

function show(s: EngineStatus | null | undefined) {
  if (!s) return;
  bar.hidden = s.state !== 'loading';
  retry.hidden = s.state !== 'error';
  if (s.state === 'ready') text.textContent = 'Bereit. Die Erkennung läuft jetzt offline.';
  else if (s.state === 'error') text.textContent = 'Der Download wurde unterbrochen. Er wird beim ersten Benutzen erneut versucht.';
  else if (s.state === 'loading') {
    const pct = Math.round(s.progress * 100);
    text.textContent = s.progress >= 0.99 ? 'Wird vorbereitet …' : `Wird im Hintergrund geladen … ${pct} %`;
    fill.style.width = `${pct}%`;
  } else text.textContent = 'Wird beim ersten Benutzen geladen.';
  if (s.state === 'ready' || s.state === 'error') { clearInterval(poll); poll = 0; }
}

chrome.runtime.onMessage.addListener((m: ToGlass) => {
  if (m?.target === 'glass' && m.type === 'engine-progress') show(m.status);
  return false;
});
const ask = () => bg<EngineStatus>({ target: 'background', type: 'engine-status' }).then(show, () => {});
// messages can get lost (a restarted background): ask again until the model is there
let poll = window.setInterval(ask, 1500);
void bg<EngineStatus>({ target: 'background', type: 'engine-warmup' }).then(show, () => {});

retry.addEventListener('click', () => {
  text.textContent = 'Wird geladen …';
  retry.hidden = true;
  void bg<EngineStatus>({ target: 'background', type: 'engine-warmup' }).then(show, () => {});
  if (!poll) poll = window.setInterval(ask, 1500);
});
