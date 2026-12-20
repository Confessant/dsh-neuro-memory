import { build } from 'esbuild'
await build({ entryPoints:['host.mjs'], outfile:'index.js', platform:'node', target:'node20', format:'esm', bundle:true })
await build({ entryPoints:['panel.mjs'], outfile:'client.js', platform:'browser', target:'es2022', format:'iife', bundle:true })
