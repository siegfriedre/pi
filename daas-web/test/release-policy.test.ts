import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { releaseCopyFilter } from '../../scripts/release-policy.mjs';

test('packaging excludes private config, mock-daas host, and symlinked dirs while keeping knowledge & prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'daas-package-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, 'source');
  const dest = join(root, 'dist');
  await mkdir(join(src, '.daas/prompts'), { recursive: true });
  await mkdir(join(src, '.daas/knowledge/docs/ops'), { recursive: true });
  await mkdir(join(src, 'public'), { recursive: true });

  for (const name of ['models.json', 'settings.json', 'custom.json', 'models.example.json', 'settings.example.json', 'backup.local.json']) {
    await writeFile(join(src, '.daas', name), name);
  }
  await writeFile(join(src, '.daas/prompts/base.md'), 'DaaS Agent');
  await writeFile(join(src, '.daas/knowledge/docs/ops/error-codes.md'), '# Error Codes');
  await writeFile(join(src, 'public/index.html'), '<html></html>');
  await writeFile(join(src, 'public/loader.js'), '// loader');
  await writeFile(join(src, 'public/mock-daas.html'), '<html>mock</html>');

  await mkdir(join(root, 'outside-private'));
  await writeFile(join(root, 'outside-private/models.json'), 'secret');
  await symlink(join(root, 'outside-private'), join(src, '.daas/linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');

  const filter = await releaseCopyFilter(src, { DAAS_MODELS_FILE: '.daas/custom.json' });
  await cp(join(src, '.daas'), join(dest, '.daas'), { recursive: true, filter });
  await cp(join(src, 'public'), join(dest, 'public'), { recursive: true, filter });

  for (const name of ['models.json', 'settings.json', 'custom.json', 'linked-dir', 'backup.local.json']) {
    await assert.rejects(readFile(join(dest, '.daas', name)));
  }
  await assert.rejects(readFile(join(dest, 'public/mock-daas.html')));
  for (const name of ['models.example.json', 'settings.example.json', 'prompts/base.md', 'knowledge/docs/ops/error-codes.md']) {
    assert.ok(await readFile(join(dest, '.daas', name), 'utf8'));
  }
  assert.ok(await readFile(join(dest, 'public/loader.js'), 'utf8'));
});
