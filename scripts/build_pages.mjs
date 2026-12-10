// Packages the 100% static GitHub Pages bundle into dist/
// Zero copyrighted game assets or binaries are included — users supply their own setup file in-browser.

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('.');
const DIST = path.join(ROOT, 'dist');

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      copyRecursive(path.join(src, entry.name), path.join(dst, entry.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

copyRecursive(path.join(ROOT, 'public'), DIST);
copyRecursive(path.join(ROOT, 'src/runtime'), path.join(DIST, 'src/runtime'));
// Disable Jekyll processing on GitHub Pages so filenames/paths are served verbatim
fs.writeFileSync(path.join(DIST, '.nojekyll'), '');

// Summarize bundle size
let totalBytes = 0;
let fileCount = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else { totalBytes += fs.statSync(p).size; fileCount++; }
  }
};
walk(DIST);
console.log(`Built static GitHub Pages bundle in dist/ (${fileCount} files, ${(totalBytes / 1024).toFixed(1)} KB total).`);
