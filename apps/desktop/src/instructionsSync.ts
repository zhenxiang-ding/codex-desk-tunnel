import { joinPath, parentOf } from './files.ts';
import type { FileEntry, FilePlace } from './files.ts';

export type Side = { target: string; root: string; style: FilePlace['style'] };
type Files = Pick<NonNullable<Window['desktop']>['files'], 'list' | 'read' | 'mkdir' | 'transfer'>;

const limit = 2 * 1024 * 1024;
const instructions = ['AGENTS.md', 'AGENTS.override.md'];
const at = (side: Side, relative: string) =>
  relative
    .split('/')
    .filter(Boolean)
    .reduce((path, name) => joinPath(side.style, path, name), side.root);
const folderOf = (path: string) => path.split('/').slice(0, -1).join('/');
const safeName = (name: string) => !!name && !['.', '..'].includes(name) && !/[\\/\0]/.test(name);

// Only regular files in the Codex instruction and repository skill locations go across.
export async function compareInstructions(files: Files, from: Side, to: Side) {
  const source = new Map<string, FileEntry[]>();
  const target = new Map<string, FileEntry[]>();
  async function list(
    cache: Map<string, FileEntry[]>,
    side: Side,
    folder: string,
  ): Promise<FileEntry[]> {
    const existing = cache.get(folder);
    if (existing) return existing;
    if (folder) {
      const name = folder.split('/').at(-1);
      const entry = (await list(cache, side, folderOf(folder))).find((v) => v.name === name);
      if (!entry) return [];
      if (entry.kind !== 'directory') throw Error(`不能同步目录 ${folder}。`);
    }
    const entries = await files.list(side.target, at(side, folder));
    cache.set(folder, entries);
    return entries;
  }
  const scanned: { path: string; size: number }[] = [];
  const sourceRoot = await list(source, from, '');
  for (const name of instructions) {
    const entry = sourceRoot.find((v) => v.name === name);
    if (entry?.kind === 'file') scanned.push({ path: name, size: entry.size });
  }
  async function walk(folder: string, depth: number) {
    if (depth > 12 || scanned.length > 500) throw Error('技能目录超过本次同步可处理的范围。');
    for (const entry of await list(source, from, folder)) {
      if (!safeName(entry.name)) continue;
      const path = `${folder}/${entry.name}`;
      if (entry.kind === 'file') scanned.push({ path, size: entry.size });
      else if (entry.kind === 'directory') await walk(path, depth + 1);
      if (scanned.length > 500) throw Error('技能目录包含超过 500 个文件。');
    }
  }
  await walk('.agents/skills', 0);
  const changes: { path: string; different: boolean }[] = [];
  for (const { path, size } of scanned) {
    const name = path.split('/').at(-1);
    const entry = (await list(target, to, folderOf(path))).find((v) => v.name === name);
    if (entry && entry.kind !== 'file') throw Error(`目标路径不是普通文件：${path}`);
    if (entry?.size === size && size <= limit) {
      const [left, right] = await Promise.all([
        files.read(from.target, at(from, path), limit),
        files.read(to.target, at(to, path), limit),
      ]);
      if (
        !left.truncated &&
        !right.truncated &&
        left.bytes.length === right.bytes.length &&
        left.bytes.every((byte, index) => byte === right.bytes[index])
      )
        continue;
    }
    changes.push({ path, different: !!entry });
  }
  return changes;
}

export async function copyInstructions(
  files: Files,
  from: Side,
  to: Side,
  paths: string[],
  overwrite: boolean,
) {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const folder = folderOf(path);
    groups.set(folder, [...(groups.get(folder) ?? []), path]);
  }
  const checked = new Set<string>();
  async function ensure(folder: string) {
    if (checked.has(folder)) return;
    const path = at(to, folder);
    if (!folder) {
      await files.list(to.target, path);
    } else {
      const parent = folderOf(folder);
      await ensure(parent);
      const existing = (await files.list(to.target, parentOf(to.style, path))).find(
        (item) => item.name === folder.split('/').at(-1),
      );
      if (!existing) await files.mkdir(to.target, path);
      else if (existing.kind !== 'directory') throw Error(`不能写入目录 ${folder}。`);
    }
    checked.add(folder);
  }
  let copied = 0;
  for (const [folder, members] of groups) {
    await ensure(folder);
    const result = await files.transfer(`instructions-${crypto.randomUUID()}`, {
      from: { target: from.target, paths: members.map((path) => at(from, path)) },
      to: { target: to.target, dir: at(to, folder) },
      conflict: overwrite ? 'replace' : 'skip',
    });
    copied += result.files;
  }
  return copied;
}
