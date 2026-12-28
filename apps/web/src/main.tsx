import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/primitives.css';
import './styles/views-core.css';
import './styles/assistant.css';
import './styles/settings.css';
import './styles/calendar.css';
import './styles/widget.css';
import './styles/voice.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
