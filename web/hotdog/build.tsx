import { cp, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { build } from "esbuild";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { Dashboard } from "./Dashboard";

const root = import.meta.dirname;
const dist = join(root, "dist");
const { metafile } = await build({
  entryPoints: [join(root, "main.tsx")],
  outdir: join(dist, "assets"),
  entryNames: "dashboard-[hash]",
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  jsx: "automatic",
  metafile: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
const script = Object.keys(metafile.outputs).find((path) => path.endsWith(".js"));
const stylesheet = script && metafile.outputs[script].cssBundle;
if (!script || !stylesheet) throw new Error("Dashboard bundle is incomplete");

const document = (
  <html lang="th">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="theme-color" content="#131b27" />
      <title>hotdog. — Cloud workspace</title>
      <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
      <link rel="stylesheet" href={`/assets/${basename(stylesheet)}`} />
    </head>
    <body>
      <div id="root"><Dashboard /></div>
      <script type="module" src={`/assets/${basename(script)}`} />
    </body>
  </html>
);

const favicon = (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
    <rect width="32" height="32" rx="7" fill="#131b27" />
    <path d="M8 8h16v13H8z M11 12l3 2.5-3 2.5 M17 17h4" fill="none"
      stroke="#e0e9f5" strokeWidth="1.5" strokeLinejoin="round" />
    <circle cx="23" cy="25" r="2" fill="#82b5ed" />
  </svg>
);

await writeFile(join(dist, "index.html"), "<!doctype html>" + renderToString(document));
await writeFile(join(dist, "favicon.svg"), renderToStaticMarkup(favicon));
await mkdir(join(dist, "downloads"), { recursive: true });
await cp(join(root, "downloads", "hotdog.apk"), join(dist, "downloads", "hotdog.apk"));
