import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertImportAllowed } from '../src/auth/import-guard.js';
import { CaliperError } from '../src/errors.js';

function tmpdir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-imp-')));
}

describe('assertImportAllowed', () => {
  it('importRoots 为空 = 不限制,任意路径放行(历史行为)', () => {
    const dir = tmpdir();
    const f = path.join(dir, 'a.step');
    fs.writeFileSync(f, 'x');
    expect(() => assertImportAllowed(f, [])).not.toThrow();
    // 无限制时原样返回入参(历史行为,不做解析)
    expect(assertImportAllowed(f, [])).toBe(f);
    // 不存在的路径在无限制时也不校验(交给后续 geo.importModel 报 E_FILE_NOT_FOUND)
    expect(() => assertImportAllowed('/nonexistent/x.step', [])).not.toThrow();
  });

  it('根内文件放行,根外文件拒(E_IMPORT_FORBIDDEN)', () => {
    const root = tmpdir();
    const outside = tmpdir();
    const inside = path.join(root, 'sub', 'model.step');
    fs.mkdirSync(path.dirname(inside), { recursive: true });
    fs.writeFileSync(inside, 'x');
    const out = path.join(outside, 'secret.step');
    fs.writeFileSync(out, 'x');

    expect(() => assertImportAllowed(inside, [root])).not.toThrow();
    // 限制模式返回【已解析真实路径】,调用方拿它去读(消除 TOCTOU)
    expect(assertImportAllowed(inside, [root])).toBe(fs.realpathSync(inside));
    try {
      assertImportAllowed(out, [root]);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CaliperError);
      expect((e as CaliperError).code).toBe('E_IMPORT_FORBIDDEN');
    }
  });

  it('../ 穿越被 realpath 挡下', () => {
    const root = tmpdir();
    const outside = tmpdir();
    const out = path.join(outside, 'etc-passwd.step');
    fs.writeFileSync(out, 'x');
    // 从 root 用 ../ 逃到 outside
    const escape = path.join(root, '..', path.basename(outside), 'etc-passwd.step');
    expect(() => assertImportAllowed(escape, [root])).toThrow(CaliperError);
  });

  it('符号链接逃逸被 realpath 挡下', () => {
    const root = tmpdir();
    const outside = tmpdir();
    const secret = path.join(outside, 'secret.step');
    fs.writeFileSync(secret, 'x');
    // root 内放一个指向 root 外文件的软链
    const link = path.join(root, 'link.step');
    fs.symlinkSync(secret, link);
    try {
      assertImportAllowed(link, [root]);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CaliperError);
      expect((e as CaliperError).code).toBe('E_IMPORT_FORBIDDEN');
    }
  });

  it('根不存在时静默跳过该根,其余根仍生效', () => {
    const root = tmpdir();
    const inside = path.join(root, 'm.step');
    fs.writeFileSync(inside, 'x');
    expect(() => assertImportAllowed(inside, ['/does/not/exist', root])).not.toThrow();
  });

  it('多根:命中任一即放行', () => {
    const r1 = tmpdir();
    const r2 = tmpdir();
    const f = path.join(r2, 'm.step');
    fs.writeFileSync(f, 'x');
    expect(() => assertImportAllowed(f, [r1, r2])).not.toThrow();
  });

  it('配了根但文件不存在 ⇒ E_FILE_NOT_FOUND(不泄露越界)', () => {
    const root = tmpdir();
    try {
      assertImportAllowed(path.join(root, 'nope.step'), [root]);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CaliperError);
      expect((e as CaliperError).code).toBe('E_FILE_NOT_FOUND');
    }
  });
});
