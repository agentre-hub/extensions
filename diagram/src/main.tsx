import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'simple-intelligent-ui/styles.css';

import './diagram.css';
import { DiagramSurfaceApp } from './diagram-page';
import { createSurfaceClient } from '../../cards/src/surface-client.mjs';

const container = document.getElementById('root');
if (container) {
  const client = createSurfaceClient();
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <DiagramSurfaceApp client={client} />
    </StrictMode>,
  );
}
