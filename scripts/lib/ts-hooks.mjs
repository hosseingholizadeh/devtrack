// Import this before any TypeScript of the app: it lets plain Node run `src/` (Node strips the types). Resolves the
// `@/` alias, extensionless imports under src/, and `next/server`, which Node cannot resolve without the extension.
import { registerHooks } from "node:module";

const src = new URL("../../src/", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    const alias = specifier.startsWith("@/");
    const local = alias || (specifier.startsWith(".") && context.parentURL?.startsWith(src));
    if (!local || /\.(ts|mjs|js|json)$/.test(specifier)) return nextResolve(specifier, context);
    return nextResolve(`${alias ? src + specifier.slice(2) : specifier}.ts`, context);
  },
});
