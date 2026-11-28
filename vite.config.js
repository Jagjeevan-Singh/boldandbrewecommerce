import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { publicHtml } from './build/public-html.js'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), publicHtml()],
  resolve: {
    extensions: ['.js', '.jsx', '.json']
  },
  server: {
    port: 5173,
    strictPort: true,
    hmr: {
      protocol: 'ws',
      host: 'localhost',
      port: 5173,
      clientPort: 5173
    },
    proxy: {
      // Proxy API requests to local Express Razorpay proxy server.
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        secure: false
      }
    }
  },
  build: {
    // Increase chunk size warning threshold (in kB)
    chunkSizeWarningLimit: 1024,
    // Optimize build for production
    minify: 'esbuild',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom'],
          firebase: ['firebase/app', 'firebase/auth', 'firebase/firestore']
        }
      }
    }
  }
})
