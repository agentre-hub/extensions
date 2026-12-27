import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const pluginDir = process.env.UI_E2E_PLUGIN_DIR;
if (!pluginDir) {
  throw new Error('UI plugin E2E must be launched via pnpm test:e2e');
}
const harnessRoot = path.join(pluginDir, 'test/e2e');
const agentreRoot = process.env.AGENTRE_REPO?.trim();
if (!agentreRoot) {
  throw new Error(
    'AGENTRE_REPO environment variable is required (path to an agentre checkout with frontend dependencies installed).',
  );
}

const frontendDir = path.join(agentreRoot, 'frontend');
const { defineConfig } = (await import(
  pathToFileURL(path.join(frontendDir, 'node_modules/vite/dist/node/index.js')).href
)) as typeof import('vite');

const require = createRequire(path.join(frontendDir, 'package.json'));
const react = require('@vitejs/plugin-react').default ?? require('@vitejs/plugin-react');
const tailwindcss = (
  await import(pathToFileURL(require.resolve('@tailwindcss/vite')).href)
).default;

const toPosixRelative = (target: string) => path.relative(harnessRoot, target).split(path.sep).join('/');

const harnessCssPaths = {
  __AGENTRE_TAILWIND__: toPosixRelative(path.join(frontendDir, 'node_modules/tailwindcss/index.css')),
  __AGENTRE_TOKENS__: toPosixRelative(path.join(frontendDir, 'packages/agentre-ui/styles/tokens.css')),
  __AGENTRE_SURFACE_FRAME__: toPosixRelative(
    path.join(frontendDir, 'packages/agentre-ui/src/surfaces/surface-frame.tsx'),
  ),
  __AGENTRE_UI_BUTTON__: toPosixRelative(
    path.join(frontendDir, 'packages/agentre-ui/src/ui/button.tsx'),
  ),
};

const resolveHarnessCssPlugin = {
  name: 'agentre-harness-css',
  enforce: 'pre',
  transform(code: string, id: string) {
    if (!id.split('?')[0].endsWith('-harness.css')) return null;
    let out = code;
    for (const [token, relPath] of Object.entries(harnessCssPaths)) {
      out = out.replaceAll(token, relPath);
    }
    return { code: out, map: null };
  },
};

export default defineConfig({
  root: harnessRoot,
  plugins: [resolveHarnessCssPlugin, react(), tailwindcss()],
  server: {
    fs: {
      allow: [pluginDir, agentreRoot],
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom', 'i18next', 'react-i18next'],
    alias: {
      '@agentre-tailwind': path.join(frontendDir, 'node_modules/tailwindcss/index.css'),
      '@agentre-tokens': path.join(frontendDir, 'packages/agentre-ui/styles/tokens.css'),
      '@agentre-surface-frame': path.join(
        frontendDir,
        'packages/agentre-ui/src/surfaces/surface-frame.tsx',
      ),
      '@agentre-ui-button': path.join(frontendDir, 'packages/agentre-ui/src/ui/button.tsx'),
      '@agentre-hub/agentre-ui/i18n': path.join(
        frontendDir,
        'packages/agentre-ui/src/i18n/index.ts',
      ),
      '@agentre-hub/agentre-ui': path.join(frontendDir, 'packages/agentre-ui/src/index.ts'),
      react: path.join(frontendDir, 'node_modules/react'),
      'react-dom': path.join(frontendDir, 'node_modules/react-dom'),
      i18next: path.join(frontendDir, 'node_modules/i18next'),
      'react-i18next': path.join(frontendDir, 'node_modules/react-i18next'),
      'lucide-react': path.join(frontendDir, 'node_modules/lucide-react'),
      'radix-ui': path.join(frontendDir, 'node_modules/radix-ui'),
    },
  },
  optimizeDeps: {
    entries: [path.join(harnessRoot, '*.html')],
  },
  cacheDir: path.join(pluginDir, '../node_modules/.vite-ui-e2e'),
});
