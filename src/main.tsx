import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import './styles.css';
import { App } from './app/App.tsx';
import { StepUpProvider } from './app/StepUp.tsx';
import { createQueryClient } from './lib/query.ts';

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');

const queryClient = createQueryClient();

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <StepUpProvider>
          <App />
        </StepUpProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
