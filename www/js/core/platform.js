// Feature and platform detection. No user-agent sniffing beyond what is unavoidable for iOS advice text.

const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';

export const isNative = () => !!(globalThis.Capacitor && globalThis.Capacitor.isNativePlatform && globalThis.Capacitor.isNativePlatform());
export const isIOS = () => /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isAndroid = () => /Android/.test(ua);
export const isPhone = () => isIOS() || isAndroid();
export const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
export const isSafari = () => /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(ua);

export const supports = {
  mediaRecorder: () => typeof MediaRecorder !== 'undefined',
  wakeLock: () => 'wakeLock' in navigator,
  webLocks: () => 'locks' in navigator,
  share: () => typeof navigator.share === 'function',
  savePicker: () => typeof window.showSaveFilePicker === 'function',
  webgpu: () => 'gpu' in navigator,
  clipboardHtml: () => typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write,
};

/** Best MediaRecorder mime type for small speech files on this browser, or '' to let the browser choose. */
export function pickRecordingMime() {
  if (!supports.mediaRecorder()) return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/mp4;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

/** File extension for a stored segment mime type. */
export function extForMime(mime = '') {
  const m = mime.toLowerCase();
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('aac')) return 'aac';
  if (m.includes('wav')) return 'wav';
  return 'webm';
}
