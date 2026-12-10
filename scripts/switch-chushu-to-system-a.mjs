#!/usr/bin/env node
/**
 * 脚本：处暑（RainYun）从 evolve 切换到体系 A。
 *
 * ## 设计原则：每一步都可逆，默认只演练
 *
 *   node scripts/switch-chushu-to-system-a.mjs --plan      # 只看要做什么
 *   node scripts/switch-chushu-to-system-a.mjs --backup    # 只做备份
 *   node scripts/switch-chushu-to-system-a.mjs --apply     # 改 profile + 导入记忆（不停桥）
 *   node scripts/switch-chushu-to-system-a.mjs --verify    # 只做体检
 *
 * ⚠️ **不停桥**：改 profile 后需要重启桥才生效，而桥是**当前对话的宿主**
 *   （实测：开发 agent 的 shell 父进程 = 桥 pid）。停桥 = 自杀。
 *   ⇒ 重启由人在飞书发 /restart，或用系统的计划任务。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { openStore } from '../store/db.mjs';

const HOME = process.env.DSH_HOME || join(process.env.HOME || '/root', '.dsh');
const LEARN = process.env.DSH_LEARNING_HOME || join(process.env.HOME || '/root', '.dsh-learning');
const PATCH = process.env.SWITCH_PATCH || join(HOME, 'profiles', 'feishu', 'cordis.patch.yml');
const EVOLVE = join(HOME, 'storages', 'evolve_memory.json');
const DB = process.env.SWITCH_DB || join(LEARN, 'learning.db');
const FEISHU = '/root/dsh-ws/dsh-feishu';
const LEARNING = '/root/dsh-ws/dsh-learning';
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
const BACKUP = `/root/dsh-ws/backup/chushu-pre-systema-${STAMP}`;

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const log = (m) => console.log(m);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts });

// ── 配置（路径都按处暑的实际布局）────────────────────────────────
const LEARNING_DB = process.env.DSH_LEARNING_HOME
  ? join(process.env.DSH_LEARNING_HOME, 'learning.db')
  : join(homedir(), '.dsh-learning', 'learning.db');
const BACKUP_ROOT = join(homedir(), '.dsh-learning', 'switch-backups');
const PLUGINS = '/root/dsh-ws/dsh-feishu/plugins';
const CLI = '/root/dsh-ws/dsh-learning/cli';
const BRIDGE_LOG = join(HOME, 'feishu', 'bridge.log');

// ── 步骤 1：备份（**必须先做**，回滚全靠它）────────────────────────
function stepBackup() {
  mkdirSync(BACKUP, { recursive: true });
  const items = [
    [PATCH, 'cordis.patch.yml'],
    [EVOLVE, 'evolve_memory.json'],
    [DB, 'learning.db'],
  ];
  for (const [src, name] of items) {
    if (!existsSync(src)) { log(`  ⚠️ 跳过（不存在）: ${src}`); continue; }
    copyFileSync(src, join(BACKUP, name));
    log(`  ✓ ${name} (${(statSync(src).size / 1048576).toFixed(1)} MB)`);
  }
  // 库很大时还要带 WAL
  for (const ext of ['-wal', '-shm']) {
    if (existsSync(DB + ext)) {
      copyFileSync(DB + ext, join(BACKUP, `learning.db${ext}`));
      log(`  ✓ learning.db${ext}`);
    }
  }
  writeFileSync(join(BACKUP, 'README.txt'), [
    '处暑 切换到体系 A 之前的备份',
    `时间: ${new Date().toISOString()}`,
    '',
    '回滚步骤:',
    '  1. 停桥（见 docs/26 §2.1）',
    '  2. cp -f cordis.patch.yml ~/.dsh/profiles/feishu/cordis.patch.yml',
    '  3. cp -f learning.db ~/.dsh-learning/learning.db   （含 -wal/-shm）',
    '  4. 起桥',
    '',
    'evolve_memory.json 只是备份，**不需要恢复**（切换不改它）。',
    '',
  ].join('\n'));
  log(`✓ 备份 → ${BACKUP}`);
}

// ── 步骤 2：改 profile patch（禁 evolve + 挂体系 A）────────────────
function stepPatch() {
  let text = readFileSync(PATCH, 'utf8');

  // 2.1 禁 evolve：给已有的 `- id: evolve` 那项加 disabled: true
  if (!/id: evolve[\s\S]{0,200}?disabled: true/.test(text)) {
    const lines = text.split('\n');
    const i = lines.findIndex((l) => /^\s*- id: evolve\s*$/.test(l));
    if (i < 0) throw new Error('patch 里找不到 `- id: evolve` 项 —— 手工确认后再改');
    // 找到该项的**块尾**。
    //
    // ⚠️ 判据要准（实测踩过两次）：
    //   - 不能停在「下一个 `- id:`」——`config:` 里的**嵌套列表**也有 `- id:`；
    //   - 不能停在「任何 `- id:`」——那会把 disabled 插到**下一个顶层项**旁边
    //     （实测插到了第 58 行、变成另一个项的键，DSH 不认）。
    //
    // 正确判据：**缩进 ≤ 2 的 `- id:`**（与 `- id: evolve` 同级）= 同级项。
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j];
      // 同级或更外层的项 ⇒ 块尾
      if (/^ {0,2}- /.test(l)) break;
      j += 1;
    }
    // 插在**最后一个内容行**之后（块尾可能隔着注释）
    let k = j - 1;
    while (k > i && (lines[k].trim() === '' || lines[k].trim().startsWith('#'))) k -= 1;
    lines.splice(k + 1, 0, '  disabled: true');
    text = lines.join('\n');
    log('✓ 已给 evolve 加 disabled: true');
  } else {
    log('· evolve 已经是 disabled，跳过');
  }

  // 2.2 挂体系 A（已存在则跳过）
  if (!text.includes('id: a1-recall')) {
    const block = [
      '',
      '- insert:',
      '    # 2026-12-10 体系 A 接入（取代 evolve）：分层召回 + 主动召回 + 工作集退出。',
      '    # ⚠️ 与 evolve **互斥**：两边都注入 = 模型看到两份记忆。',
      '    #',
      '    # 回滚：把上面 evolve 那项的 disabled 改回 false，并删掉这几个 id。',
      '    - id: a1-recall',
      `      name: ${FEISHU}/plugins/a1-recall.js`,
      '      config:',
      '        enabled: true',
      `        cliPath: ${LEARNING}/cli/recall.mjs`,
      `        dbPath: ${DB}`,
      '        # machine 留空 ⇒ CLI 自动探测本机 machineId()',
      `        noteCliPath: ${LEARNING}/cli/note.mjs`,
      `        opportunityCliPath: ${LEARNING}/cli/reflect.mjs`,
      '',
      '    # 认知线索与反思机会（独立挂载，CI profile 也是这么挂的）',
      '    - id: cognition-note',
      `      name: ${FEISHU}/plugins/cognition-note.js`,
      '      config:',
      '        enabled: true',
      `        cliPath: ${LEARNING}/cli/note.mjs`,
      `        dbPath: ${DB}`,
      '',
      '    - id: reflection-opportunity',
      `      name: ${FEISHU}/plugins/reflection-opportunity.js`,
      '      config:',
      '        enabled: true',
      `        cliPath: ${LEARNING}/cli/reflect.mjs`,
      `        dbPath: ${DB}`,
      '',
    ].join('\n');
    // ⚠️ **追加一个独立的新 `- insert:` 块**（不是插进已有块）。
    //
    // 2026-12-10 实测踩到：原来用 `lastIndexOf('- insert:')` 找插入点，
    // 但那个位置落在 `preset-minimal` 的**嵌套 plugins 列表**里 ⇒
    // YAML 报 "bad indentation of a sequence entry (832:7)"。
    //
    // 文件末尾追加一个顶层 `- insert:` 是最稳的（顶层是数组，追加数组项合法）。
    // ⚠️ **追加到文件末尾**（顶层数组追加数组项，合法）。
    if (!/^\s*- insert:/m.test(text)) {
      throw new Error('patch 里找不到 `- insert:` —— 手工确认后再改');
    }
    text = text.replace(/\s*$/, '\n') + block + '\n';
    log('✓ 已挂 a1-recall + cognition-note + reflection-opportunity');
  } else {
    log('· a1-recall 已存在，跳过');
  }

  writeFileSync(PATCH, text, 'utf8');
  log(`✓ patch → ${PATCH}`);
}

// ── 步骤 3：导入 evolve 记忆到体系 A ─────────────────────────────
function stepImport() {
  // ⚠️ 必须显式指定库 —— 否则 import-evolve 会用它自己读到的 DSH_LEARNING_HOME，
  // 而那可能不是我们要导入的那一个（实测踩过：导到了另一个库）。
  // ⚠️ **env 必须是 `{env: {...}}` 嵌套结构** —— execFileSync 的 opts 是
  // `{encoding, env, ...}`。直接展开成顶层 ⇒ 子进程**继承父进程环境** ⇒
  // DSH_LEARNING_DB 丢了 ⇒ 导入打到**生产库**（实测踩过，生产库被导了 505 条）。
  const out = run(process.execPath, [join(LEARNING, 'cli/import-evolve.mjs'), '--evolve', EVOLVE], {
    env: { ...process.env, DSH_LEARNING_DB: DB },
  });
  const j = JSON.parse(out.slice(out.indexOf('{')));
  log(`✓ 导入：${j.imported} 条（跳过 ${j.skipped}，失败 ${j.failed}）`);
  if (j.failed > 0) throw new Error(`导入有 ${j.failed} 条失败，**中止**（先查原因，别继续）`);
}

// ── 步骤 4：验证（不依赖桥，验的是库和配置）────────────────────────
function stepVerify() {
  // ⚠️ 库可能还不存在（首次接入）⇒ 用可写模式打开（会创建）。
  const db = openStore(DB, { readonly: false });
  const cog = db.prepare('SELECT COUNT(*) n FROM cognition').get().n;
  const ep = db.prepare('SELECT COUNT(*) n FROM episode').get().n;
  db.close();
  const patch = readFileSync(PATCH, 'utf8');
  const hasA1 = patch.includes('id: a1-recall');
  const evolveDisabled = /- id: evolve[\s\S]{0,400}?disabled: true/.test(patch);
  log(`✓ 认知 ${cog} 条 | episode ${ep} 个 | a1-recall ${hasA1 ? '已挂' : '缺失'} | evolve ${evolveDisabled ? '已禁' : '仍在'}`);
  if (!hasA1 || !evolveDisabled) throw new Error('配置不对，**不要起桥**');
}

// ── 主流程 ───────────────────────────────────────────────────────
function main() {
  if (has('--plan')) {
    log('【计划】处暑切换到体系 A：');
    log('  1. 备份  ~/.dsh/profiles/feishu/cordis.patch.yml');
    log('     备份  ~/.dsh/storages/evolve_memory.json');
    log('     备份  ~/.dsh-learning/learning.db');
    log('  2. 改 profile：禁用 evolve + 挂 a1-recall');
    log('  3. 导入 evolve 记忆 → 体系 A 的 cognition');
    log('  4. 验证（库 + 配置）');
    log('');
    log('⚠️ 改完配置要**重启桥**才生效 —— 本脚本不碰桥（它是你的宿主）。');
    log('   重启：在飞书里发 /restart（经计划任务在进程外重启，会话保持可接续）。');
    return;
  }
  const steps = [];
  if (!has('--no-backup')) steps.push(stepBackup);
  if (!has('--backup-only')) { steps.push(stepPatch, stepImport); }
  if (has('--verify')) steps.push(stepVerify);
  for (const s of steps) { log(`--- ${s.name.replace('step', '')} ---`); s(); }
  log('\n完成。**下一步：重启桥，然后发一条消息验证注入。**');
}

main();
