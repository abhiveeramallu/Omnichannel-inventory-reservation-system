import react from "@vitejs/plugin-react";
import type { ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";

// The UI never calls the backend cross-origin: the dev server (and nginx in
// Docker) proxies these prefixes to the two API replicas and the payment provider.
const API1 = process.env.API1_URL ?? "http://localhost:8001";
const API2 = process.env.API2_URL ?? "http://localhost:8002";
const PAY = process.env.PAY_URL ?? "http://localhost:9100";

function route(prefix: string, target: string): ProxyOptions {
  return {
    target,
    changeOrigin: true,
    rewrite: (path) => path.slice(prefix.length) || "/",
    // A dead upstream must look like it does behind nginx (502), so the UI's
    // failover logic sees "replica unreachable", not an application 500.
    configure: (proxy) => {
      proxy.on("error", (err, _req, res) => {
        if ("writeHead" in res && !res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "BAD_GATEWAY", message: `${target} unreachable: ${(err as NodeJS.ErrnoException).code ?? err.message}` }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.PORT ?? 5173),
    strictPort: true,
    proxy: {
      "/api/api1": route("/api/api1", API1),
      "/api/api2": route("/api/api2", API2),
      "/pay": route("/pay", PAY),
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["src/test/setup.ts"],
    // The live end-to-end test needs running replicas; it only runs via `npm run test:e2e`.
    exclude: process.env.E2E ? ["**/node_modules/**"] : ["**/node_modules/**", "**/*.e2e.test.ts"],
  },
});
