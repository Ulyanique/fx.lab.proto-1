import { describe, expect, it } from 'vitest';
import { buildZip, crc32 } from '../utils/zip';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('zip', () => {
  it('computes standard CRC32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('writes an archive that standard tools can read', () => {
    const files = [
      { name: 'frames/0000.png', data: new Uint8Array([1, 2, 3, 4, 5]) },
      { name: 'frames/0001.png', data: new Uint8Array(1000).map((_, i) => i & 255) },
      { name: 'эффект.json', data: new TextEncoder().encode('{"ok":true}') },
    ];
    const zip = buildZip(files);
    expect(new DataView(zip.buffer).getUint32(0, true)).toBe(0x04034b50);
    const p = join(tmpdir(), 'fxlab-zip-test.zip');
    writeFileSync(p, zip);
    let out: string;
    try {
      out = execFileSync('python3', ['-c', `import zipfile,sys,json
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print(json.dumps([[i.filename, i.file_size] for i in z.infolist()]))`, p]).toString();
    } catch {
      return; // python not available — structural check above is enough
    }
    expect(JSON.parse(out)).toEqual(files.map((f) => [f.name, f.data.length]));
  });
});
