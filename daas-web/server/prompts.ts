import { resolve } from 'node:path';
import { AppError, readApproved } from './safety.ts';

/** Administrator-owned prompt files, loaded as a startup snapshot. Not registered as model-readable resources. */
export async function loadSystemPrompt(root: string): Promise<string> {
  try {
    const folder = resolve(root, '.daas/prompts');
    const [base, common, domains] = await Promise.all(
      ['base.md', 'common.md', 'domains.md'].map(file => readApproved(folder, file, 32000)),
    );
    if ([base, common, domains].some(text => !text.trim())) throw new Error('Empty prompt');
    return [base, common, domains].join('\n\n');
  } catch {
    throw new AppError('PROMPT_CONFIG_ERROR', 'DaaS 提示词文件缺失、为空或不符合只读资源要求，请管理员检查配置。', 503);
  }
}
