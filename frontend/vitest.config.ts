import { defineConfig } from "vitest/config";
import path from "node:path";

// Scoped to pure, dependency-free modules — no jsdom, no React. The rest of the
// frontend is verified by typecheck + the headless-browser screenshot loop.
export default defineConfig({
  test: {
    include: [
      "app/api/chat/route.test.ts",
      "lib/chart-engine/**/*.test.ts",
      "lib/api-fetch.test.ts",
      "lib/bars-cache-persist.test.ts",
      "lib/market-ws-mux.test.ts",
      "lib/proposal-outcome.test.ts",
      "lib/workspace/watchlist-sort.test.ts",
    ],
    environment: "node",
  },
  resolve: {
    alias: { "@": path.resolve(__dirname) },
  },
});
