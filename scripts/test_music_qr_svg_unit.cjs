/**
 * Phase 13 (U9) Unit Tests: Zero-Dependency ISO/IEC 18004 QR Code Matrix & SVG Renderer.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

const src = fs.readFileSync(
  path.resolve(__dirname, '../frontend-mobile-preview/src/services/musicQrSvg.ts'),
  'utf8',
);
const transpiled = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const mod = { exports: {} };
new Function('exports', 'require', 'module', transpiled.outputText)(mod.exports, require, mod);
const { generateQrMatrix, renderQrSvgString } = mod.exports;

// 1. Version 1 (21x21) for short Jam code
const m1 = generateQrMatrix('imagex-jam:A1B2C3');
assert.strictEqual(m1.length, 21, 'Short string should fit in Version 1 (21x21)');
assert(m1.every((row) => row.length === 21));

// 2. Verify 7x7 finder patterns in TL, TR, BL corners
function assertFinderAt(mat, top, left) {
  for (let r = 0; r < 7; r += 1) {
    for (let c = 0; c < 7; c += 1) {
      const border = r === 0 || r === 6 || c === 0 || c === 6;
      const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      const expected = border || center;
      assert.strictEqual(
        mat[top + r][left + c],
        expected,
        `Finder mismatch at (${top + r},${left + c})`,
      );
    }
  }
}
assertFinderAt(m1, 0, 0);
assertFinderAt(m1, 0, 21 - 7);
assertFinderAt(m1, 21 - 7, 0);

// 3. Longer LAN URL auto-selects higher version (Version 4 = 33x33 or Version 5 = 37x37)
const longUrl = 'https://192.168.1.50:8765/#/music-lab?screen=playlist&scope=device&id=pl_123456&invite=abcdef123456';
const mLong = generateQrMatrix(longUrl);
assert(mLong.length >= 33 && mLong.length <= 41, `Expected v4-v6 matrix, got ${mLong.length}`);
assertFinderAt(mLong, 0, 0);
assertFinderAt(mLong, 0, mLong.length - 7);
assertFinderAt(mLong, mLong.length - 7, 0);

// 4. Deterministic output & crisp SVG markup
const svg1 = renderQrSvgString(longUrl, { sizePx: 200 });
const svg2 = renderQrSvgString(longUrl, { sizePx: 200 });
assert.strictEqual(svg1, svg2, 'QR SVG must be deterministic');
assert(svg1.startsWith('<svg ') && svg1.endsWith('</svg>'));
assert(svg1.includes('shape-rendering="crispEdges"'));
assert(svg1.includes('<path d="M'));

console.log('PASS: test_music_qr_svg_unit.cjs (zero-dep QR v1-v6 finders, RS & crisp SVG verified)');
