import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { svgOutputs, variants } from '../../scripts/generate-brand-icons.mjs';
describe('brand app icons', () => {
  it('keeps committed SVG artwork in sync with the generator', () => {
    for (const { variant, path } of svgOutputs) {
      expect(existsSync(path), `missing ${path}`).toBe(true);
      expect(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'), `${path} drifted; run npm run brand-icons`).toBe(variants[variant]);
    }
  });

});
