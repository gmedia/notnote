import 'katex/dist/katex.min.css';
import { createRoot } from 'react-dom/client';
import { AuthGate } from './components/auth-gate.js';

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('Missing #root element');
}

createRoot(rootElement).render(<AuthGate />);
