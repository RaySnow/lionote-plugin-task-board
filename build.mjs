import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { strToU8, zipSync } from 'fflate';

const project = dirname(fileURLToPath(import.meta.url));
const manifestBytes = readFileSync(join(project, 'manifest.json'));
const manifest = JSON.parse(manifestBytes);
const styles = readFileSync(join(project, 'shared.css'), 'utf8');
const bundled = await build({
  absWorkingDir: project,
  entryPoints: ['page.js'],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'chrome110',
});

// 宿主在原样的 <head> 后注入 SDK。预览和上传复用同一个内联页面。
const script = bundled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="lionote-page-layout" content="inline-title">
  <title>项目看板</title>
  <style>${styles}</style>
</head>
<body>
  <header class="toolbar" id="toolbar"></header>
  <div role="alert" id="status"></div>
  <main id="content"></main>
  <script>${script}
  </script>
</body>
</html>
`;
writeFileSync(join(project, 'index.html'), html);
const archive = zipSync({
  'manifest.json': manifestBytes,
  'index.html': strToU8(html),
}, { mtime: new Date(2020, 0, 1), level: 9 });
const filename = `${manifest.id}-${manifest.version}.zip`;
writeFileSync(join(project, filename), archive);
console.log(filename, archive.length, '字节');
console.log('SHA-256', createHash('sha256').update(archive).digest('hex'));
