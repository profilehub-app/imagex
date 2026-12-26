import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { registerAppShellServiceWorker } from './services/appShellSw';
import { installAndroidFetchInterceptor } from './services/apiBase';
import './index.css';
import './components/profile-hub/timeline/timeline-theme.css';
import './components/settings/youtube-session.css';
import './components/video-player/ui/universal-player.css';
import './components/video-player/floating-mini-player.css';

// Must run before React mounts so any embedded Android APK rewrites /api/* requests.
installAndroidFetchInterceptor();
registerAppShellServiceWorker();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
