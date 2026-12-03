// @ts-check
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, before, it } from 'node:test';

import { fixtures } from './fixtures.js';
import { initLocal } from './helpers.js';

const here = dirname(fileURLToPath(import.meta.url));

/** Arrays written as columns, cut short: reading them throws, whatever byte the stream stops at. */
describe('columns', () => {
  /** @type {gc.sdk.Abi} */
  let abi;

  before(async () => {
    abi = await initLocal();
  });

  fixtures.forEach((fx, i) => {
    if (!fx.name.startsWith('columns: ')) {
      return;
    }
    it(`#${i} ${fx.name} cut short`, async () => {
      const bytes = new Uint8Array(await readFile(join(here, 'fixtures', `${i}.gcb`)));
      // cut anywhere past the headers, the columns of [values, reference] included
      const reader = new gc.sdk.AbiReader(abi, bytes.slice().buffer);
      reader.headers();
      const start = bytes.length - reader.peekView().length;
      for (let len = start; len < bytes.length - 1; len += Math.max(1, Math.floor((bytes.length - start) / 64))) {
        const cut = new gc.sdk.AbiReader(abi, bytes.slice(0, len).buffer);
        cut.headers();
        assert.throws(() => cut.deserialize(), `reading ${len} of ${bytes.length} bytes`);
      }
    });
  });
});
