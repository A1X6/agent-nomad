import { describe, expect, it } from 'vitest';

import { collected } from './fakes.ts';
import {
  fromBundleFiles,
  localPathResolver,
  preferLocalEquivalents,
  toBundleFiles,
} from '../src/push/bundle-files.ts';

describe('a byte order mark', () => {
  const resolver = localPathResolver('linux', '/home/a');
  const script = collected('hooks/hi.ps1', '\uFEFFWrite-Host "ünï"\r\n');

  // Windows PowerShell 5.1 reads a script without one in the PC's old code page.
  it('comes back with the file', () => {
    const [back] = fromBundleFiles(toBundleFiles([script], resolver), resolver);
    expect(back?.content).toEqual(script.content);
  });

  it('missing in a setup saved before it was kept, is no difference', () => {
    const [entry] = toBundleFiles([collected(script.path, 'Write-Host "ünï"\r\n')], resolver);
    if (entry === undefined) throw new Error('no entry');
    const restored = fromBundleFiles([entry], resolver);
    const [kept] = preferLocalEquivalents([entry], restored, [script], resolver);
    expect(kept?.content).toEqual(script.content);
  });
});
