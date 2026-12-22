import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initOsiMobileDocument } from '@osi/mobile-kit';
import App from './App';
import './index.css';

initOsiMobileDocument('hub');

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
