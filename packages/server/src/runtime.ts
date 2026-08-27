import { buildApp } from './app.js';
import type { CaliperConfig } from './config.js';
import { ModelRegistry } from './registry.js';
import { GeometryClient } from './geometry/client.js';
import { StudyManager } from './sim/study-manager.js';
import { restoreModelRegistry, cleanupModelsDir, cleanupJobsDir } from './persistence.js';

export function createRuntime(
  config: CaliperConfig,
  log: (msg: string) => void = console.error,
) {
  const registry = new ModelRegistry();
  const geo = new GeometryClient(() => {
    log('geometry worker 异常退出,已清空模型注册表');
    registry.clear();
  });
  const studies = new StudyManager({ geo, registry, config });

  // 启动重建:先恢复元数据/作业记录到内存, 再按磁盘上限做 LRU 清理(清理结果同步回内存)。
  const restoredModels = restoreModelRegistry(config.dataDir, registry);
  log(`已恢复 ${restoredModels} 个模型元数据`);
  const restoredStudies = studies.restoreFromDisk();
  log(`已恢复 ${restoredStudies} 个作业记录`);
  const removedModels = cleanupModelsDir(config.dataDir, config.maxModelsOnDisk);
  for (const id of removedModels) registry.delete(id);
  log(`已清理 ${removedModels.length} 个超限模型目录`);
  const removedJobs = cleanupJobsDir(config.dataDir, config.maxJobsOnDisk);
  for (const id of removedJobs) studies.remove(id);
  log(`已清理 ${removedJobs.length} 个超限作业目录`);

  const app = buildApp({ config, registry, geo, studies });
  return { app, geo, registry, studies };
}
