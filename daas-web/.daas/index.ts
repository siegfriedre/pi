import type { Registry } from '../server/registry.ts';
import { analyzeData } from './extensions/data-analyze.ts';

// 显式插件注册入口（禁止自动目录发现与运行期动态安装，启动后 registry.seal() 立即封口）。
// 新增自定义工具插件只需 2 步：
// 1) 在 daas-web/.daas/extensions/ 新建插件文件（导出 ExtensionToolDefinition）；
// 2) 在下方 import 并调用 registry.registerTool(yourTool) 即可。
export default function register(registry: Registry): void {
  registry.registerAnalyzer(analyzeData);

  // 示例：
  // registry.registerTool(myCustomTool);
}
