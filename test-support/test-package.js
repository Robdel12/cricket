import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };

// Resolve everything from a new app, outside Cricket's workspace and dev dependencies.
let cwd = await mkdtemp(join(tmpdir(), 'cricket-package-'));
let run = (program, ...args) => execFileSync(program, args, { cwd, stdio: 'inherit' });

try {
  let [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', cwd]));
  let tarball = join(cwd, filename);
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    private: true,
    type: 'module',
    packageManager: manifest.packageManager,
    dependencies: { [manifest.name]: `file:./${filename}` }
  }));
  run('pnpm', 'install', '--ignore-scripts', '--no-frozen-lockfile');
  run('pnpm', 'audit', '--prod');

  let imports = Object.keys(manifest.exports).map(key => `import '${manifest.name}${key.slice(1)}';`);
  await copyFile('examples/docs-start.js', join(cwd, 'hello.js'));
  await writeFile(join(cwd, 'smoke.js'), `
    ${imports.join('\n')}
    import assert from 'node:assert/strict';
    import { createTestRuntime } from '@robdel12/cricket/test';
    import { app } from './hello.js';

    let { api, cleanup } = await createTestRuntime(app);
    try {
      let result = await api.get('/hello/Cricket');
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { message: 'Hey, Cricket!' });
    } finally {
      await cleanup();
    }
  `);
  run(process.execPath, 'smoke.js');
  run('pnpm', 'exec', 'cricket', 'init', '.');
  run('pnpm', 'exec', 'cricket', 'new', 'domain', 'projects', 'api/domains', '--with', 'all');
  run('pnpm', 'exec', 'cricket', 'check', 'api/index.js');

  // Release jobs publish these exact bytes.
  if (process.argv[2])
    await copyFile(tarball, process.argv[2]);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
