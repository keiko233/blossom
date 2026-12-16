import { paraglideVitePlugin } from "@inlang/paraglide-js";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { devtools } from "@tanstack/devtools-vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { fileURLToPath } from "node:url";
import Icons from "unplugin-icons/vite";
import { defineConfig, loadEnv } from "vite";

import { clientEnvSchema, serverEnvSchema } from "./src/lib/env-schema.ts";

const config = defineConfig(({ mode, command }) => {
  const runtimeEnv = loadEnv(mode, import.meta.dirname, "");
  clientEnvSchema.parse(runtimeEnv); // client VITE_* vars are baked into the bundle -> validate at build
  if (command === "serve" && !process.env.SKIP_ENV_VALIDATION) {
    // dev-only fail-fast; production validates server env at runtime via getServerEnv() (src/lib/env.ts)
    serverEnvSchema.parse(runtimeEnv);
  }

  return {
    clearScreen: false,
    resolve: {
      alias: {
        "@/lib/ssh-engine-factory": fileURLToPath(
          new URL("./src/lib/ssh-engine-factory.node.ts", import.meta.url),
        ),
      },
      tsconfigPaths: true,
    },
    plugins: [
      devtools(),
      paraglideVitePlugin({
        project: "./project.inlang",
        outdir: "./src/paraglide",
        strategy: ["cookie", "baseLocale"],
      }),
      tailwindcss(),
      tanstackStart({
        importProtection: {
          include: [/^src\//, /^\.\.\/packages\//],
          client: { specifiers: ["@blossom/database/server"] },
        },
        router: {
          generatedRouteTree: `route-tree.gen.ts`,
          routeTreeFileHeader: [`/* oxlint-disable */`, `// @ts-nocheck`],
          routeFileIgnorePattern: "_modules",
        },
      }),
      // nitro goes AFTER tanstackStart per its docs
      nitro({
        preset: "node-server",
        features: { websocket: true },
      }),
      viteReact(),
      babel({
        presets: [reactCompilerPreset()],
      }),
      Icons({
        compiler: "jsx",
        jsx: "react",
      }),
    ],
  };
});

export default config;
