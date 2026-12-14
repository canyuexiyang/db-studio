import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { installModalFocus } from './ui/modalFocus';
import './styles.css';

const el = document.getElementById('root');
if (!el) throw new Error('#root 不存在，index.html 被改坏了');

installModalFocus(el);
createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
