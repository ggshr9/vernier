import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { studyDefSchema } from '../src/sim/study.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';

// 回归测试:force 字段曾用 z.tuple([...]),经 zod→JSON Schema 转换后
// 产出 draft-07 风格的元组(`items` 为 schema 数组:[{type:'number'},...]),
// 被下游(如 kimi 的 litellm 网关)按 2020-12 严格元校验拒绝,整个 completions 请求 400。
// 现改为 z.array(z.number()).length(3),必须产出标准单 schema `items`。
describe('studyDefSchema JSON Schema 形态', () => {
  it('z.toJSONSchema: loads[].force.items 是单个 number schema,不是数组', () => {
    const schema = z.toJSONSchema(studyDefSchema) as any;
    const forceSchema = schema.properties.loads.items.properties.force;
    expect(Array.isArray(forceSchema.items)).toBe(false);
    expect(forceSchema.items).toEqual({ type: 'number' });
    expect(forceSchema.minItems).toBe(3);
    expect(forceSchema.maxItems).toBe(3);
  });

  it('MCP SDK 实际转换路径(registerTool 默认 draft-7 target)同样产出标准 items', () => {
    // 这是 tools/list 响应实际走的代码路径(见 @modelcontextprotocol/sdk
    // server/zod-json-schema-compat.js:toJsonSchemaCompat,默认 target 为 draft-7,
    // 正是旧版 z.tuple 产出 items 数组、被 litellm 拒绝的那条路径)。
    const out = toJsonSchemaCompat(studyDefSchema, { strictUnions: true, pipeStrategy: 'input' }) as any;
    const forceSchema = out.properties.loads.items.properties.force;
    expect(Array.isArray(forceSchema.items)).toBe(false);
    expect(forceSchema.items).toEqual({ type: 'number' });
  });
});
