import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    const localImport = /^\.\/[\w-]+$/.test(specifier) && context.parentURL?.includes("/src/lib/");
    return next(localImport ? specifier + ".ts" : specifier, context);
  },
});

globalThis.fetch = async () => { throw new Error("External fetch is disabled in tests"); };

let searchInstance = 0;

export function loadSearch() {
  return import(new URL("../src/lib/osm-search.ts?test=" + ++searchInstance, import.meta.url).href);
}
