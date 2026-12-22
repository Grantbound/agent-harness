import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

const isDesktopApp = Boolean(
  (window as { grantboundDesktop?: unknown }).grantboundDesktop
  || /\bElectron\b/i.test(navigator.userAgent),
);

if ('serviceWorker' in navigator && !isDesktopApp) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
