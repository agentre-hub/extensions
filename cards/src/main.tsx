import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'simple-intelligent-ui/styles.css';

import './cards.css';
import './diagram.css';
import { SurfaceApp } from './surface-app';
import { createSurfaceClient } from './surface-client.mjs';

const container = document.getElementById('root');
if (container) {
  const client = createSurfaceClient();
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <SurfaceApp client={client} />
    </StrictMode>,
  );
}
