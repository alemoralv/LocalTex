import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { bootTheme, ThemeProvider } from './theme/ThemeProvider';
import './styles/tokens.css';
import './styles/app.css';

// Apply the localStorage-backed theme to :root BEFORE React renders
// anything, so the very first paint already shows the user's last theme
// instead of tokens.css's hardcoded dark default (M5, plan section 10:
// "instant paint, no flash"). <ThemeProvider> re-derives the same state on
// mount and then reconciles against GET /api/config.
bootTheme();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('#root element not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </StrictMode>,
);
