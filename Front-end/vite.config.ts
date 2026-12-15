import { defineConfig } from 'vite'
import fs from 'fs'
import path from 'path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [],
  // Debug logging stays in development; the production build leaves it out
  esbuild: {
    pure: ['console.log', 'console.debug']
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    https: {
      key: fs.existsSync(path.resolve(__dirname, '../certs/localhost.key')) 
        ? fs.readFileSync(path.resolve(__dirname, '../certs/localhost.key'))
        : undefined,
      cert: fs.existsSync(path.resolve(__dirname, '../certs/localhost.crt'))
        ? fs.readFileSync(path.resolve(__dirname, '../certs/localhost.crt'))
        : undefined,
    },
    cors: true,
    proxy: {
      '/api': {
        target: 'http://localhost:5001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, '')
      },
      // Same backend paths that nginx forwards in the Docker setup
      '^/(me|logout|set-alias|search-friends|add-friends|list-friends|friends|friends-status|friend|uploads|users|ai|onevone|tournaments|tournament/join|auth)($|/)': {
        target: 'http://localhost:5001',
        changeOrigin: true
      },
      // Online multiplayer WebSocket
      '/ws': {
        target: 'http://localhost:5001',
        ws: true,
        changeOrigin: true
      }
    }
  }
})
