import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Zama's browser SDK runs its WASM in a worker and must not be pre-bundled.
  optimizeDeps: { exclude: ['@zama-fhe/sdk'] },
  worker: { format: 'es' },
});
