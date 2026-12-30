import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@shared": path.resolve(import.meta.dirname, "../src/shared"),
    },
  },
  build: {
    // Baseline Widely Available browser floor (chrome111/edge111/firefox114/safari16.4),
    // compatible with both esbuild and rolldown/lightningcss targets.
    target: ["chrome111", "edge111", "firefox114", "safari16.4"],
    outDir: "../web",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "ui-vendor",
              test: /node_modules[\\/](@radix-ui|radix-ui|lucide-react|sonner)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:20385",
      "/viewer/ws": {
        target: "ws://127.0.0.1:20385",
        ws: true,
      },
    },
  },
});
