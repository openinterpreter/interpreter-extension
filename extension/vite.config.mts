import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig, normalizePath } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// Bundle the playwriter package version into the extension so it can report
// which playwriter version it was built against. CLI/MCP use this to warn
// when the extension is outdated.
const playwriterPkg = JSON.parse(readFileSync(resolve(__dirname, '../playwriter/package.json'), 'utf-8'))

const defineEnv: Record<string, string> = {
  'process.env.PLAYWRITER_PORT': JSON.stringify(process.env.PLAYWRITER_PORT || '19988'),
  __PLAYWRITER_VERSION__: JSON.stringify(playwriterPkg.version),
  __PLAYWRITER_OPEN_WELCOME_PAGE__: JSON.stringify(process.env.PLAYWRITER_OPEN_WELCOME_PAGE !== '0'),
}
if (process.env.TESTING) {
  defineEnv['import.meta.env.TESTING'] = 'true'
}

// Allow tests to build per-port extension outputs to avoid parallel run conflicts.
const outDir = process.env.PLAYWRITER_EXTENSION_DIST || 'dist'
// PRODUCTION builds the Chrome Web Store extension (controlWorker.ts, manifest.json).
// Every other build is the relay extension used for development and CI.
const store = Boolean(process.env.PRODUCTION)
const copySource = (relativePath: string) => normalizePath(resolve(__dirname, relativePath))

export default defineConfig({
  plugins: [
    viteStaticCopy({
      targets: [
        {
          // vite-plugin-static-copy expects POSIX-style glob paths on Windows.
          src: copySource(store ? 'icons/icon-gray-*.png' : 'icons/icon-*.png'),
          dest: 'icons',
        },
        {
          src: copySource('icons/GENERATED-FROM-APP-ICON.txt'),
          dest: 'icons',
        },

        {
          src: copySource(store ? 'manifest.json' : 'manifest.relay.json'),
          dest: '.',
          rename: 'manifest.json',
          transform: (content) => {
            const manifest = JSON.parse(content)

            // Only include tabs permission during testing
            if (process.env.TESTING) {
              if (!manifest.permissions.includes('tabs')) {
                manifest.permissions.push('tabs')
              }
            }

            // Inject key for stable extension ID in dev/test builds (not production)
            // This ensures all developers get the same extension ID: pebbngnfojnignonigcnkdilknapkgid
            if (!process.env.PRODUCTION) {
              manifest.key =
                'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwCJoq5UYhOo5x8s50pVBUHjQ8idyUHnZFDj1JspWJPe6kvM7RFIaE/y5WTAH05kuK0R7v/ipcGA4ywA5wKdPKHZzkl5xstlNPj0Ivu4CqLobU7eY5G3k3Gq7wql2pbwb/A8Nat4VLbfBjQLA6TGWd3LQOHS6M0B3AvrtEw7DLDUdGKh4SCLewCbdlDIzpXQwKOzrRPyLFBwj9eEeITy5aNwJ9r9JMNBvACVZiRCHsGI6DufU+OiIO232l/8OoNNt6kdTMyNgiqOogFApXPJwREUwZHGqjXD3s6bXiBIQtwkNyZfemHKkxj6g/fhCV2EMgTY6+ikQEY1gEJMrRVmcYQIDAQAB'
            }

            return JSON.stringify(manifest, null, 2)
          },
        },
        store
          ? { src: copySource('src/store/welcome.html'), dest: 'src' }
          : { src: copySource('src/tab-capture.html'), dest: '.' },
      ],
    }),
  ],

  build: {
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      input: store
        ? {
            background: resolve(__dirname, 'src/controlWorker.ts'),
            welcome: resolve(__dirname, 'src/store/welcome.ts'),
          }
        : {
            background: resolve(__dirname, 'src/background.ts'),
            welcome: resolve(__dirname, 'src/welcome.html'),
            'tab-capture': resolve(__dirname, 'src/tab-capture.ts'),
          },
      output: {
        entryFileNames: '[name].js',
        format: 'es',
      },
    },
  },
  define: defineEnv,
})
