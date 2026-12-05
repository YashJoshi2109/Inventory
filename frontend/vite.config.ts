import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.webp", "icons/*.png"],
      manifest: {
        name: "SIER Lab Inventory",
        short_name: "SIERLab",
        description: "AI-powered laboratory inventory control system",
        theme_color: "#0f172a",
        background_color: "#0f172a",
        display: "standalone",
        orientation: "portrait-primary",
        start_url: "/",
        scope: "/",
        icons: [
          // Rendered from ledger/pwa/icon.svg by ledger/scripts/make-icons.sh.
          // They were missing before, so these paths fell through to the SPA's
          // index.html and browsers reported an invalid image.
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
        categories: ["productivity", "utilities"],
        shortcuts: [
          {
            name: "Scan",
            url: "/scan",
            description: "Start barcode scanning",
            icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
          },
          {
            name: "Dashboard",
            url: "/dashboard",
            description: "View inventory dashboard",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,ico,png,svg,woff2}"],
        // Do not serve SPA shell for /api or /uploads navigations if intercepted by SW.
        // /ledger/ is the offline ledger's phone app, with its own service
        // worker and shell; this worker must not answer its navigations with
        // the cloud app's index.html.
        navigateFallbackDenylist: [/^\/api/, /^\/uploads/, /^\/ledger(\/|$)/],
        runtimeCaching: [
          {
            urlPattern: /^https?:\/\/.*\/api\/v1\/(items|locations|dashboard)/,
            handler: "NetworkFirst",
            options: {
              cacheName: "api-cache",
              expiration: { maxEntries: 100, maxAgeSeconds: 300 },
              networkTimeoutSeconds: 3,
            },
          },
          {
            urlPattern: /^https?:\/\/.*\/uploads\//,
            handler: "CacheFirst",
            options: {
              cacheName: "barcode-images",
              expiration: { maxEntries: 500, maxAgeSeconds: 86400 * 30 },
            },
          },
        ],
      },
      devOptions: { enabled: true },
    }),
  ],
  server: {
    port: 5173,
    // The shared design system (fonts included) lives in ../packages/ui.
    fs: { allow: [".", "../packages/ui"] },
    proxy: {
      "/api": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
      "/uploads": {
        target: "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  resolve: {
    alias: { "@": "/src" },
    // @sear/ui is linked from ../packages/ui and imported as source. Its bare
    // imports must resolve to this app's single copy of each library, or the
    // page would load two Reacts.
    dedupe: ["react", "react-dom", "lucide-react"],
  },
});
