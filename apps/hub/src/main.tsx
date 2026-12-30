import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initOsiMobileDocument } from '@osi/mobile-kit';
import App from './App';
import './index.css';

initOsiMobileDocument('hub');

// Cookie-free Web Hub session ping (strictly browser-only on deployed OSI HTTPS origins)
try {
  const isTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window;
  const host = window.location.hostname;
  const isDeployedWeb =
    window.location.protocol === 'https:' &&
    (host === 'jameshyojaelee.github.io' ||
      host === 'openscienceinfra.com' ||
      host === 'app.openscienceinfra.com');
  if (!isTauri && isDeployedWeb && !window.sessionStorage.getItem('osi:studio_open:openscienceinfra-ios')) {
    window.sessionStorage.setItem('osi:studio_open:openscienceinfra-ios', '1');
    void fetch('https://openscienceinfra.com/api/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: 'openscienceinfra-ios',
        event: 'studio_open',
        surface: 'web-studio',
        detail: 'web',
      }),
      keepalive: true,
    }).catch(() => {});
  }
} catch {
  /* ignore storage/network errors */
}

// Register the offline & chunk-reassembly Service Worker when running as the Web / iOS PWA
// (never inside native Tauri WebView where assets are bundled locally).
if (
  typeof window !== 'undefined' &&
  !('__TAURI_INTERNALS__' in window) &&
  'serviceWorker' in navigator
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

const container = document.getElementById('root');
if (!container) throw new Error('#root missing from index.html');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
