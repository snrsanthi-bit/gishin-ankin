import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 開発中は /ws・/auth・/api をサーバー（pnpm dev:server、ポート8787）へ中継する。
// 画面とサーバーが同じ場所（localhost:5173）に見えるので、ログインのクッキーがそのまま使える
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/ws": { target: "ws://localhost:8787", ws: true },
      "/auth": "http://localhost:8787",
      "/api": "http://localhost:8787",
    },
  },
});
