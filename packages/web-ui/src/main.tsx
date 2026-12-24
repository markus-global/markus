import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './i18n/index.ts';
import { App } from './App.tsx';
import { AgentActivityOverlay } from './pages/AgentActivityOverlay.tsx';
import { LayoutProvider } from './contexts/LayoutContext.tsx';
import './index.css';
import { installAnimationBudget } from './animationBudget.ts';

// Pause all CSS animations while the window is hidden/unfocused — see
// animationBudget.ts for the measurements behind this.
installAnimationBudget();

// Electron's per-agent activity window is a standalone route rendered in the
// same Web UI origin (same login cookies). It must not mount the full app shell.
const isAgentActivityWindow = window.location.hash.startsWith('#/agent-activity');
if (isAgentActivityWindow) {
  document.documentElement.classList.add('agent-activity-overlay');
  document.documentElement.style.background = 'transparent';
  document.body.style.background = 'transparent';
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isAgentActivityWindow ? (
      <AgentActivityOverlay />
    ) : (
      <LayoutProvider>
        <App />
      </LayoutProvider>
    )}
  </StrictMode>,
);
