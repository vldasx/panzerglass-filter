// Real Enter key for browsers without chrome.debugger (Firefox): Windows SendInput, as if the user pressed it.
// Safety: the key goes out only when the foreground window belongs to the browser process that started this
// helper (one of our ancestor processes). The helper never types text, only Enter.

import { createRequire } from 'node:module';

type Koffi = typeof import('koffi');
let api: null | {
  foregroundPid(): number;
  ancestors(): Set<number>;
  pressEnter(): boolean;
} = null;

function init() {
  if (api) return api;
  const koffi = createRequire(import.meta.url)('koffi') as Koffi;
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const GetForegroundWindow = user32.func('void* __stdcall GetForegroundWindow()');
  const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32_t* pid)');

  const KEYBDINPUT = koffi.struct('KEYBDINPUT', { wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const MOUSEINPUT = koffi.struct('MOUSEINPUT', { dx: 'int32_t', dy: 'int32_t', mouseData: 'uint32_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const INPUT_U = koffi.union('INPUT_U', { mi: MOUSEINPUT, ki: KEYBDINPUT });
  const INPUT = koffi.struct('INPUT', { type: 'uint32_t', u: INPUT_U });
  const SendInput = user32.func('uint32_t __stdcall SendInput(uint32_t n, INPUT* inputs, int size)');

  const PROCESSENTRY32W = koffi.struct('PROCESSENTRY32W', {
    dwSize: 'uint32_t', cntUsage: 'uint32_t', th32ProcessID: 'uint32_t', th32DefaultHeapID: 'uintptr_t',
    th32ModuleID: 'uint32_t', cntThreads: 'uint32_t', th32ParentProcessID: 'uint32_t', pcPriClassBase: 'int32_t',
    dwFlags: 'uint32_t', szExeFile: koffi.array('char16_t', 260, 'Array'),
  });
  const CreateToolhelp32Snapshot = kernel32.func('void* __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)');
  const Process32FirstW = kernel32.func('int __stdcall Process32FirstW(void* snap, _Inout_ PROCESSENTRY32W* e)');
  const Process32NextW = kernel32.func('int __stdcall Process32NextW(void* snap, _Inout_ PROCESSENTRY32W* e)');
  const CloseHandle = kernel32.func('int __stdcall CloseHandle(void* h)');
  const TH32CS_SNAPPROCESS = 0x2;
  const entrySize = koffi.sizeof(PROCESSENTRY32W);
  const inputSize = koffi.sizeof(INPUT);

  api = {
    foregroundPid() {
      const hwnd = GetForegroundWindow();
      if (!hwnd) return 0;
      const pid = [0];
      GetWindowThreadProcessId(hwnd, pid);
      return pid[0];
    },
    ancestors() {
      const parent = new Map<number, number>();
      const snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      try {
        const e: Record<string, unknown> = { dwSize: entrySize };
        let ok = Process32FirstW(snap, e);
        while (ok) {
          parent.set(e.th32ProcessID as number, e.th32ParentProcessID as number);
          e.dwSize = entrySize;
          ok = Process32NextW(snap, e);
        }
      } finally { CloseHandle(snap); }
      const out = new Set<number>();
      let pid = process.pid;
      for (let i = 0; i < 16; i++) {
        const p = parent.get(pid);
        if (!p || out.has(p)) break;
        out.add(p);
        pid = p;
      }
      return out;
    },
    pressEnter() {
      const VK_RETURN = 0x0d, KEYEVENTF_KEYUP = 0x2, INPUT_KEYBOARD = 1;
      const key = (flags: number) => ({ type: INPUT_KEYBOARD, u: { ki: { wVk: VK_RETURN, wScan: 0x1c, dwFlags: flags, time: 0, dwExtraInfo: 0 } } });
      return SendInput(2, [key(0), key(KEYEVENTF_KEYUP)], inputSize) === 2;
    },
  };
  return api;
}

export type EnterResult = { ok: true } | { ok: false; reason: 'unsupported' | 'not-foreground' | 'failed'; detail?: string };

export function pressEnter(): EnterResult {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' };
  try {
    const a = init();
    const fg = a.foregroundPid();
    if (!fg || !a.ancestors().has(fg)) return { ok: false, reason: 'not-foreground' };
    return a.pressEnter() ? { ok: true } : { ok: false, reason: 'failed' };
  } catch (err) {
    return { ok: false, reason: 'failed', detail: String((err as Error)?.message ?? err).slice(0, 200) };
  }
}
