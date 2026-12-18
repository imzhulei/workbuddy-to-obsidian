'use strict';

const obsidian = require('obsidian');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const DEFAULTS = {
  backend: 'workbuddy', // workbuddy | magpie | openai
  magpieUrl: 'http://127.0.0.1:3425', // magpie 网关地址
  magpieKey: 'magpie', // 网关不校验 key，占位即可
  openaiUrl: '', // 标准 OpenAI 兼容接口 Base URL（one-api/vLLM/LM Studio/DeepSeek 等）
  openaiKey: '', // 接口 API Key
  cliPath: '',
  nodePath: '',
  permissionMode: 'acceptEdits', // default | acceptEdits | bypassPermissions
  model: '', // 留空 = 用后端默认
  includeNote: true,
  showThinking: false,
  idleTimeoutSec: 300,
};

// ---------- 路径探测 ----------
function uniq(arr) { return Array.from(new Set(arr.filter(Boolean))); }

function joinPath(parts) { return path.join.apply(path, parts); }

// 安装根目录展开为 CLI 候选路径：兼容旧版扁平布局与 5.13+ 的 versions/<ver>/ 版本化布局
function cliCandidates(root, suffix) {
  const out = [joinPath([root].concat(suffix))];
  const vroot = joinPath([root, 'versions']);
  let vers = [];
  try {
    vers = fs.readdirSync(vroot).filter(d => versionOf(d)).sort((a, b) => {
      const x = versionOf(a), y = versionOf(b);
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
      return 0;
    });
  } catch (_) {}
  for (const v of vers) out.push(joinPath([vroot, v].concat(suffix)));
  return out;
}

function findCli(override) {
  const suffix = ['resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'];
  const roots = [];
  if (override) roots.push(override);
  // Windows: 扫描所有盘符的常见安装位置（本机在 D 盘，官方插件只找 C 盘所以失败）
  const local = process.env.LOCALAPPDATA || joinPath([os.homedir(), 'AppData', 'Local']);
  roots.push(joinPath([local, 'Programs', 'WorkBuddy']));
  roots.push(joinPath([local, 'WorkBuddy']));
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  roots.push(joinPath([pf, 'WorkBuddy']));
  if (process.platform === 'win32') {
    for (let d = 67; d <= 90; d++) {
      const drive = String.fromCharCode(d) + ':';
      if (!fs.existsSync(drive + '\\')) continue;
      roots.push(joinPath([drive, 'Program Files', 'WorkBuddy']));
      roots.push(joinPath([drive, 'Program Files (x86)', 'WorkBuddy']));
    }
  }
  roots.push(joinPath(['/opt', 'WorkBuddy']));
  roots.push(joinPath(['/usr', 'lib', 'workbuddy']));
  const c = [];
  for (const r of uniq(roots)) {
    if (override) c.push(r); else c.push(...cliCandidates(r, suffix));
  }
  const tried = uniq(c);
  for (const p of tried) { try { if (fs.statSync(p).isFile()) return { path: p, tried }; } catch (_) {} }
  return { path: null, tried };
}

function versionOf(dir) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(dir);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function findNode(override, cliPath) {
  const c = [];
  if (override) c.push({ path: override, electron: false });
  const vdir = joinPath([os.homedir(), '.workbuddy', 'binaries', 'node', 'versions']);
  let dirs = [];
  try { dirs = fs.readdirSync(vdir).filter(d => versionOf(d)).sort((a, b) => {
    const x = versionOf(a), y = versionOf(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
    return 0;
  }); } catch (_) {}
  for (const d of dirs) {
    c.push({ path: joinPath([vdir, d, 'node.exe']), electron: false });
    c.push({ path: joinPath([vdir, d, 'bin', 'node']), electron: false });
  }
  // 系统 node
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    c.push({ path: joinPath([dir, 'node.exe']), electron: false });
    c.push({ path: joinPath([dir, 'node']), electron: false });
  }
  // Electron 兜底：WorkBuddy.exe 以 Node 模式运行
  if (cliPath) {
    const m = cliPath.replace(/[\\/]+/g, '/');
    const idx = m.indexOf('/resources/app.asar.unpacked/cli/bin/codebuddy');
    if (idx >= 0) {
      const exe = process.platform === 'win32' ? 'WorkBuddy.exe' : 'WorkBuddy';
      const root = m.slice(0, idx);
      c.push({ path: joinPath([root, exe]), electron: true });
      // 5.13+ 版本化布局：根在 versions/<ver>/，exe 在其上一级安装目录
      const up = root.split('/').slice(0, -2).join('/');
      if (up) c.push({ path: joinPath([up, exe]), electron: true });
    }
  }
  const seen = new Set(); const candidates = [];
  for (const x of c) {
    const key = (x.path || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key); candidates.push(x);
  }
  for (const x of candidates) { try { if (fs.statSync(x.path).isFile()) return Object.assign({}, x, { tried: candidates.map(y => y.path) }); } catch (_) {} }
  return { path: null, electron: false, tried: candidates.map(y => y.path) };
}

// ---------- CLI 调用 ----------
function buildEnv(node) {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  // 关键：WorkBuddy 5.x 的 CLI 只打包了 lite-wb bundle，不设这个变量会 MODULE_NOT_FOUND
  env.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
  if (node && node.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function buildArgs(settings, sessionId) {
  const a = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--permission-mode', settings.permissionMode || 'acceptEdits',
  ];
  if (sessionId) a.push('--resume', sessionId);
  // model 留空 = 用 WorkBuddy 默认；只有从可用列表里选的 ID 才会传
  if (settings.model) a.push('--model', settings.model);
  return a;
}

// ---------- NDJSON 事件解析 ----------
function parseEvents(stream, onEvent) {
  stream.setEncoding('utf8');
  let buf = '';
  stream.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch (_) {}
    }
  });
  return () => {
    if (buf.trim()) { try { onEvent(JSON.parse(buf.trim())); } catch (_) {} }
    buf = '';
  };
}

// 通用 HTTP 请求（magpie 网关用），返回 {status, body}
function request(url, opts) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(url, opts || {}, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    if (opts && opts.timeout) req.setTimeout(opts.timeout, () => req.destroy(new Error('请求超时')));
    if (opts && opts.body) req.write(opts.body);
    req.end();
  });
}

class Client {
  constructor(plugin) { this.plugin = plugin; }
  isMagpie() { return this.plugin.settings.backend === 'magpie'; }
  isOpenai() { return this.plugin.settings.backend === 'openai'; }
  isHttp() { return this.isMagpie() || this.isOpenai(); }
  // 按后端取各自配置：magpie 用本地网关默认值，openai 用标准接口配置
  apiConf() {
    const s = this.plugin.settings;
    if (this.isMagpie()) return { url: s.magpieUrl || 'http://127.0.0.1:3425', key: s.magpieKey || 'magpie', name: 'magpie 网关' };
    return { url: s.openaiUrl || '', key: s.openaiKey || '', name: 'OpenAI 兼容接口' };
  }
  // Base URL 归一化：可填 host:port / http://host:port / 含 /v1 的完整路径，统一去尾斜杠；缺协议自动补 http://
  apiBase() {
    let u = (this.apiConf().url || '').trim().replace(/\/+$/, '');
    if (!u) return null;
    if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
    return u;
  }
  apiPath(p) { const b = this.apiBase(); if (!b) return null; return /\/v\d+$/i.test(b) ? b + p : b + '/v1' + p; }
  authHeaders() { return { 'Authorization': 'Bearer ' + (this.apiConf().key || 'placeholder') }; }
  async checkVersionHttp() {
    const url = this.apiPath('/models');
    if (!url) return { ok: false, error: this.apiConf().name + '地址未配置' };
    try {
      const res = await request(url, { headers: this.authHeaders(), timeout: 10000 });
      if (res.status !== 200) return { ok: false, error: '接口返回 HTTP ' + res.status + ': ' + res.body.slice(0, 200) };
      const d = JSON.parse(res.body);
      return { ok: true, version: this.apiConf().name + ' (' + (d.data || []).length + ' 个模型)', cli: url, node: 'HTTP', runtime: 'OpenAI API' };
    } catch (e) { return { ok: false, error: '连不上 ' + url + ': ' + e.message }; }
  }
  resolve() {
    const s = this.plugin.settings;
    const cli = findCli(s.cliPath);
    const node = findNode(s.nodePath, cli.path);
    return { cli, node };
  }
  checkVersion() {
    if (this.isHttp()) return this.checkVersionHttp();
    const r = this.resolve();
    if (!r.cli.path) return Promise.resolve({ ok: false, error: 'CLI 未找到', resolution: r });
    const cmd = r.node.path || r.cli.path;
    const args = r.node.path ? [r.cli.path, '--version'] : ['--version'];
    return new Promise(resolve => {
      cp.execFile(cmd, args, { env: buildEnv(r.node), windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
        const out = String(stdout || '').trim();
        if (err && !out) return resolve({ ok: false, error: String(stderr || err.message).slice(0, 300), resolution: r });
        const m = /(\d+\.\d+\.\d+)/.exec(out);
        resolve({ ok: true, version: m ? m[1] : out, cli: r.cli.path, node: r.node.path, runtime: r.node.electron ? 'Electron(Node 模式)' : 'Node.js', resolution: r });
      });
    });
  }
  async listModelsHttp() {
    const url = this.apiPath('/models');
    if (!url) return [];
    try {
      const res = await request(url, { headers: this.authHeaders(), timeout: 10000 });
      if (res.status !== 200) return [];
      const d = JSON.parse(res.body);
      return (d.data || []).map(m => m.id).filter(Boolean);
    } catch (e) { return []; }
  }
  // 从 CLI --help 里解析"Currently supported: (...)"——这是账号实际可用的模型列表
  listModels() {
    if (this.isHttp()) return this.listModelsHttp();
    const r = this.resolve();
    if (!r.cli.path || !r.node.path) return Promise.resolve([]);
    return new Promise(resolve => {
      cp.execFile(r.node.path, [r.cli.path, '--help'], { env: buildEnv(r.node), windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        const out = String(stdout || '');
        const m = /--model <model>[\s\S]*?Currently supported: \(([^)]*)\)/.exec(out);
        if (!m) return resolve([]);
        const ids = m[1].split(',').map(s => s.trim()).filter(Boolean);
        // 实测：内置模型（不带 custom-local: 前缀）在独立 CLI 下必然报 Authentication required，
        // 因为走 WorkBuddy 桌面端账号会话，独立进程拿不到。故只保留可用的：
        // 空值（默认模型）和 custom-local:*（第三方/自定义，走通用 API Key）
        const seen = new Set(); const models = [];
        for (const id of ids) {
          if (!id.startsWith('custom-local:')) continue; // 过滤内置模型
          if (seen.has(id.toLowerCase())) continue;
          seen.add(id.toLowerCase());
          models.push(id);
        }
        resolve(models);
      });
    });
  }
  // OpenAI 兼容后端（magpie / openai）：/v1/chat/completions，SSE 流式
  sendHttp(sessionId, prompt, cwd, handlers) {
    const conf = this.apiConf();
    const abortedFlag = { aborted: false };
    let curReq = null;
    const base = this.apiBase();
    const finishEarly = msg => { handlers.onError(msg); handlers.onClose(0); };
    (async () => {
      if (abortedFlag.aborted) return;
      if (!base) return finishEarly(conf.name + '地址未配置');
      let model = this.plugin.settings.model;
      if (!model) {
        // 未选模型时：magpie 用网关聚合路由默认值；标准接口取列表第一个
        if (this.isMagpie()) model = 'auto/gpt-6-luna';
        else {
          const ids = await this.listModelsHttp();
          if (!ids.length) return finishEarly('接口未返回模型列表，请检查地址与 Key');
          model = ids[0];
        }
      }
      const body = JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: true,
      });
      let gotText = false;
      const s = this.plugin.settings;
      const mod = base.startsWith('https:') ? https : http;
      let req;
      try {
        req = mod.request(this.apiPath('/chat/completions'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + (conf.key || 'placeholder'),
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: (s.idleTimeoutSec || 300) * 1000,
        }, res => {
          res.setEncoding('utf8');
          let buffer = '';
          res.on('data', chunk => {
            if (abortedFlag.aborted) return;
            buffer += chunk;
            let i;
            while ((i = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, i).trim();
              buffer = buffer.slice(i + 1);
              if (!line || !line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (data === '[DONE]') { handlers.onDone({}); return; }
              let ev;
              try { ev = JSON.parse(data); } catch (_) { continue; }
              // 部分网关在 200 流里返回 error 对象
              if (ev.error && handlers.onError) { handlers.onError(typeof ev.error === 'string' ? ev.error : (ev.error.message || JSON.stringify(ev.error))); continue; }
              const delta = ev.choices && ev.choices[0] && ev.choices[0].delta;
              if (!delta) continue;
              if (delta.content) { gotText = true; handlers.onText(delta.content); }
              // reasoning_content / reasoning 作为 thinking（各家字段不一）
              const rc = delta.reasoning_content || delta.reasoning;
              if (rc && handlers.onThinking) handlers.onThinking(rc);
              // 工具调用活动
              if (delta.tool_calls && handlers.onTool) {
                for (const tc of delta.tool_calls) {
                  if (tc.function && tc.function.name) handlers.onTool(tc.function.name);
                }
              }
            }
          });
          res.on('end', () => {
            if (!gotText) handlers.onError('接口未返回内容（HTTP ' + res.statusCode + '）');
            handlers.onClose(res.statusCode);
          });
        });
      } catch (e) { return finishEarly('请求失败: ' + e.message); }
      if (abortedFlag.aborted) { try { req.destroy(); } catch (_) {} return; }
      curReq = req;
      req.on('error', e => { if (!abortedFlag.aborted) { handlers.onError('接口错误: ' + e.message); handlers.onClose(0); } });
      req.on('timeout', () => { req.destroy(new Error('接口超时')); });
      req.write(body);
      req.end();
    })();
    return { abort() { abortedFlag.aborted = true; if (curReq) { try { curReq.destroy(); } catch (_) {} } } };
  }
  send(sessionId, prompt, cwd, handlers) {
    if (this.isHttp()) return this.sendHttp(sessionId, prompt, cwd, handlers);
    const r = this.resolve();
    if (!r.cli.path) { handlers.onError('CLI 未找到，请检查 WorkBuddy 安装或手动设置 CLI 路径'); return { abort() {} }; }
    if (!r.node.path) { handlers.onError('Node 运行时未找到'); return { abort() {} }; }
    // 保护：内置模型 ID（不带 custom-local:）在独立 CLI 下必报认证错，自动降级为默认
    const s = this.plugin.settings;
    if (s.model && !s.model.startsWith('custom-local:')) {
      const bad = s.model;
      s.model = '';
      this.plugin.saveSettings();
      if (handlers.onNotice) handlers.onNotice('内置模型 ' + bad + ' 需桌面端会话，已切回默认模型');
    }
    const args = buildArgs(this.plugin.settings, sessionId);
    const cmd = r.node.path;
    const fullArgs = [r.cli.path].concat(args);
    const env = buildEnv(r.node);
    let child;
    try {
      child = cp.spawn(cmd, fullArgs, { cwd: cwd || undefined, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { handlers.onError('启动失败: ' + e.message); return { abort() {} }; }
    let streamedChars = 0;
    const flush = parseEvents(child.stdout, ev => {
      if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) handlers.onSession(ev.session_id);
      // 增量事件（--include-partial-messages）：逐字流式
      if (ev.type === 'stream_event' && ev.event) {
        const e = ev.event;
        if (e.type === 'content_block_delta' && e.delta) {
          if (e.delta.type === 'text_delta' && e.delta.text) { streamedChars += e.delta.text.length; handlers.onText(e.delta.text); }
          else if (e.delta.type === 'thinking_delta' && e.delta.thinking && handlers.onThinking) handlers.onThinking(e.delta.thinking);
        }
        // 工具调用开始：content_block_start 里带 tool_use
        if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use' && handlers.onTool) {
          handlers.onTool(e.content_block.name || 'tool');
        }
      }
      // 完整 assistant 消息作为兜底：仅在没收到任何增量文本时补发
      if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        let full = '';
        for (const b of ev.message.content) if (b.type === 'text' && b.text) full += b.text;
        if (full && streamedChars === 0) handlers.onText(full);
      }
      if (ev.type === 'result') handlers.onDone(ev);
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { if (stderr.length < 2000) stderr += d; });
    child.on('error', e => handlers.onError('进程错误: ' + e.message));
    child.on('close', code => {
      flush();
      if (code !== 0 && stderr.trim()) handlers.onError(stderr.trim().split(/\r?\n/).slice(-3).join(' / '));
      handlers.onClose(code);
    });
    const input = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } };
    try { child.stdin.write(JSON.stringify(input) + '\n'); child.stdin.end(); } catch (e) { handlers.onError('写入 stdin 失败: ' + e.message); }
    return { abort() { try { child.kill(); } catch (_) {} } };
  }
}

// 填充模型下拉框
function fillModelSelect(select, models, current, backend) {
  const isHttp = backend === 'magpie' || backend === 'openai';
  if (!select) return;
  select.empty();
  select.createEl('option', { value: '', text: backend === 'magpie' ? '默认 (auto/gpt-6-luna)' : backend === 'openai' ? '默认 (列表第一个)' : '默认模型' });
  if (isHttp) {
    // OpenAI 兼容后端模型按 provider 前缀（含 /）分组
    const groups = {};
    const order = [];
    for (const id of models) {
      const prefix = id.includes('/') ? id.split('/')[0] : 'other';
      if (!groups[prefix]) { groups[prefix] = []; order.push(prefix); }
      groups[prefix].push(id);
    }
    // 把 auto 和常用放前面
    order.sort((a, b) => {
      const pri = x => x === 'auto' ? 0 : x === 'magpie' ? 1 : 2;
      return pri(a) - pri(b) || a.localeCompare(b);
    });
    for (const prefix of order) {
      const g = select.createEl('optgroup', { attr: { label: prefix } });
      for (const id of groups[prefix]) {
        g.createEl('option', { value: id, text: id.slice(prefix.length + 1) || id });
      }
    }
  } else {
    const custom = models.filter(m => m.startsWith('custom-local:'));
    const g1 = select.createEl('optgroup', { attr: { label: '自定义 / 第三方' } });
    for (const id of custom) g1.createEl('option', { value: id, text: id.slice('custom-local:'.length) });
  }
  select.value = current || '';
}

// ---------- 设置页 ----------
class SettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    new obsidian.Setting(containerEl).setName('检测 WorkBuddy').setDesc('自动定位 CLI 与 Node 并试运行 --version').addButton(b =>
      b.setButtonText('检测').onClick(async () => {
        const r = await this.plugin.client.checkVersion();
        const box = this.resultEl;
        if (!box) return;
        box.empty();
        if (r.ok) {
          box.createEl('div', { cls: 'wb-ok', text: '✓ ' + r.version + ' | CLI: ' + r.cli + ' | Node: ' + r.node + ' [' + r.runtime + ']' });
        } else {
          box.createEl('div', { cls: 'wb-err', text: '✗ ' + r.error });
          const tried = r.resolution && r.resolution.cli && r.resolution.cli.tried;
          if (tried && tried.length) {
            const ul = box.createEl('ul');
            for (const p of tried.slice(0, 8)) ul.createEl('li', { text: p });
          }
        }
      }));
    this.resultEl = containerEl.createDiv('wb-check-result');
    new obsidian.Setting(containerEl).setName('后端').setDesc('WorkBuddy CLI = 调本机 workbuddy 自带命令行；magpie 网关 = 本机 magpie；OpenAI 接口 = 任意标准 OpenAI 兼容服务（one-api/vLLM/LM Studio/DeepSeek 等），后两者均支持 HTTP 获取模型')
      .addDropdown(d => d.addOption('workbuddy', 'WorkBuddy CLI').addOption('magpie', 'magpie 网关').addOption('openai', 'OpenAI 兼容接口')
        .setValue(this.plugin.settings.backend || 'workbuddy')
        .onChange(async v => { this.plugin.settings.backend = v; await this.plugin.saveSettings(); this.display(); }));
    if (this.plugin.settings.backend === 'magpie') {
      new obsidian.Setting(containerEl).setName('magpie 网关地址').setDesc('magpie 本地 API 地址，默认 http://127.0.0.1:3425')
        .addText(t => t.setPlaceholder('http://127.0.0.1:3425').setValue(this.plugin.settings.magpieUrl || '').onChange(async v => { this.plugin.settings.magpieUrl = v.trim(); await this.plugin.saveSettings(); }));
    }
    if (this.plugin.settings.backend === 'openai') {
      new obsidian.Setting(containerEl).setName('接口地址 (Base URL)').setDesc('OpenAI 兼容服务地址，如 http://127.0.0.1:8000/v1 或 https://api.deepseek.com；可省略协议与 /v1 后缀')
        .addText(t => t.setPlaceholder('http://127.0.0.1:8000/v1').setValue(this.plugin.settings.openaiUrl || '').onChange(async v => { this.plugin.settings.openaiUrl = v.trim(); await this.plugin.saveSettings(); }));
      new obsidian.Setting(containerEl).setName('API Key').setDesc('接口鉴权 Key（sk-...），部分本地服务（LM Studio/vLLM 默认）可留空')
        .addText(t => t.setPlaceholder('sk-...').setValue(this.plugin.settings.openaiKey || '').onChange(async v => { this.plugin.settings.openaiKey = v.trim(); await this.plugin.saveSettings(); }));
    }
    new obsidian.Setting(containerEl).setName('CLI 路径').setDesc('留空自动探测；手动填写需指向 ...\\cli\\bin\\codebuddy 文件（不是目录）')
      .addText(t => t.setPlaceholder('(自动探测)').setValue(this.plugin.settings.cliPath).onChange(async v => { this.plugin.settings.cliPath = v.trim(); await this.plugin.saveSettings(); }));
    new obsidian.Setting(containerEl).setName('Node 运行时').setDesc('留空自动探测；可填 node.exe 或 WorkBuddy.exe')
      .addText(t => t.setPlaceholder('(自动探测)').setValue(this.plugin.settings.nodePath).onChange(async v => { this.plugin.settings.nodePath = v.trim(); await this.plugin.saveSettings(); }));
    const backend = this.plugin.settings.backend || 'workbuddy';
    const httpBackend = backend === 'magpie' || backend === 'openai';
    const modelSetting = new obsidian.Setting(containerEl).setName('模型')
      .setDesc(httpBackend ? '从接口 /v1/models 读取全部模型（按前缀分组）；留空=默认'
                        : '从 WorkBuddy CLI 读取可用模型；留空=默认。内置模型需桌面端会话，独立调用会报认证错，故不列出');
    let modelSelect = null;
    modelSetting.addDropdown(d => {
      modelSelect = d;
      d.addOption('', '默认模型');
      d.setValue(this.plugin.settings.model || '');
      d.onChange(async v => { this.plugin.settings.model = v; await this.plugin.saveSettings(); });
    }).addButton(b => b.setButtonText('刷新模型列表').onClick(async () => {
      b.setDisabled(true);
      const models = await this.plugin.client.listModels();
      fillModelSelect(modelSelect && modelSelect.selectEl, models, this.plugin.settings.model, this.plugin.settings.backend);
      b.setDisabled(false);
      new obsidian.Notice('已加载 ' + models.length + ' 个模型');
    }));
    // 首次进设置页时异步加载模型
    this.plugin.client.listModels().then(models => {
      fillModelSelect(modelSelect && modelSelect.selectEl, models, this.plugin.settings.model, this.plugin.settings.backend);
    });
    new obsidian.Setting(containerEl).setName('权限模式').setDesc('只读=不写文件；允许编辑=可改笔记但不能执行命令；完全访问=含 shell')
      .addDropdown(d => d.addOption('default', '只读').addOption('acceptEdits', '允许编辑').addOption('bypassPermissions', '完全访问')
        .setValue(this.plugin.settings.permissionMode).onChange(async v => { this.plugin.settings.permissionMode = v; await this.plugin.saveSettings(); }));
    new obsidian.Setting(containerEl).setName('携带当前笔记').setDesc('勾选后把当前笔记路径与全文一起发送')
      .addToggle(t => t.setValue(this.plugin.settings.includeNote).onChange(async v => { this.plugin.settings.includeNote = v; await this.plugin.saveSettings(); }));
    new obsidian.Setting(containerEl).setName('显示思考过程').setDesc('在回复上方显示折叠的思考块')
      .addToggle(t => t.setValue(this.plugin.settings.showThinking).onChange(async v => { this.plugin.settings.showThinking = v; await this.plugin.saveSettings(); }));
    new obsidian.Setting(containerEl).setName('空闲超时（秒）').setDesc('多长时间没有输出就中断本轮')
      .addText(t => t.setValue(String(this.plugin.settings.idleTimeoutSec)).onChange(async v => { const n = Number(v); if (n > 0) { this.plugin.settings.idleTimeoutSec = n; await this.plugin.saveSettings(); } }));
  }
}

// ---------- 对话视图（右侧边栏） ----------
const VIEW_TYPE = 'workbuddy-chat-view';
class ChatView extends obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.sessionId = null;
    this.handle = null;
    this.lastCursor = null;
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'WorkBuddy 对话'; }
  getIcon() { return 'bot'; }
  onOpen() {
    this.containerEl.addClass('workbuddy-chat-view');
    const contentEl = this.containerEl.children[1];
    contentEl.empty();
    contentEl.addClass('wb-chat-modal');
    const head = contentEl.createDiv('wb-head');
    head.createEl('span', { cls: 'wb-title', text: 'WorkBuddy' });
    this.modelSelect = head.createEl('select', { cls: 'wb-model' });
    this.modelSelect.createEl('option', { value: '', text: '默认模型' });
    this.modelSelect.value = this.plugin.settings.model || '';
    this.modelSelect.onchange = async () => {
      this.plugin.settings.model = this.modelSelect.value;
      await this.plugin.saveSettings();
    };
    this.loadModels();
    this.modeChip = head.createEl('span', { cls: 'wb-chip', text: this.modeLabel() });
    head.createEl('button', { cls: 'wb-clear', text: '新对话' }).onclick = () => { this.sessionId = null; this.logEl.empty(); this.welcome(); };
    this.logEl = contentEl.createDiv('wb-log');
    this.welcome();
    const foot = contentEl.createDiv('wb-foot');
    this.inputEl = foot.createEl('textarea', { cls: 'wb-input', attr: { placeholder: '给 WorkBuddy 发消息… (Enter 发送, Shift+Enter 换行)' } });
    const bar = foot.createDiv('wb-bar');
    this.statusEl = bar.createEl('span', { cls: 'wb-status', text: '' });
    this.sendBtn = bar.createEl('button', { cls: 'wb-send', text: '发送' });
    this.sendBtn.onclick = () => this.submit();
    this.inputEl.addEventListener('keydown', e => {
      // Enter 发送；Shift+Enter 换行（多行输入）
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.submit(); }
    });
    setTimeout(() => this.inputEl.focus(), 50);
  }
  async loadModels() {
    const sel = this.modelSelect;
    const models = await this.plugin.client.listModels();
    if (!sel || !sel.isConnected || !models.length) return;
    fillModelSelect(sel, models, this.plugin.settings.model, this.plugin.settings.backend);
  }
  modeLabel() {
    const backend = { workbuddy: 'WorkBuddy', magpie: 'magpie', openai: 'OpenAI' }[this.plugin.settings.backend] || 'WorkBuddy';
    const perm = { default: '只读', acceptEdits: '可编辑', bypassPermissions: '完全访问' }[this.plugin.settings.permissionMode] || '可编辑';
    return backend + ' · ' + perm;
  }
  welcome() {
    this.logEl.createEl('div', { cls: 'wb-welcome', text: 'Ask WorkBuddy anything about this vault.' });
  }
  activeNote() {
    const v = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!v || !v.file) return null;
    return { path: v.file.path, editor: v.editor, view: v };
  }
  async submit() {
    const text = this.inputEl.value.trim();
    if (!text) return;
    if (this.handle) { new obsidian.Notice('正在回复中，请先停止'); return; }
    this.inputEl.value = '';
    const note = this.activeNote();
    const s = this.plugin.settings;
    let prompt = text;
    if (note && s.includeNote) {
      let body = '';
      try { body = note.editor.getValue() || ''; } catch (_) {}
      prompt = '[当前笔记: ' + note.path + ']\n\n' + (body ? body + '\n\n---\n\n' : '') + '用户问题: ' + text;
      this.lastCursor = note.editor.getCursor();
    }
    const row = this.logEl.createDiv('wb-row wb-user');
    row.createEl('div', { cls: 'wb-role', text: '你' });
    const bubble = row.createEl('div', { cls: 'wb-bubble', text: text });
    const reply = this.logEl.createDiv('wb-row wb-ai');
    reply.createEl('div', { cls: 'wb-role', text: 'WorkBuddy' });
    const answer = reply.createEl('div', { cls: 'wb-bubble wb-answer' });
    let answerText = '';
    let thinkingText = '';
    let thinkBox = null;
    let done = false;
    let errHappened = false;
    const startTime = Date.now();
    let timer = null;
    const setStatus = (phase, extra) => {
      const sec = ((Date.now() - startTime) / 1000).toFixed(1);
      const bits = [phase + ' ' + sec + 's'];
      if (answerText) bits.push(answerText.length + ' 字');
      if (extra) bits.push(extra);
      this.statusEl.setText(bits.join(' · '));
    };
    setStatus('连接中');
    timer = window.setInterval(() => { if (!done) setStatus(thinkingText && !answerText ? '思考中' : (answerText ? '回复中' : '连接中')); }, 500);
    // 工具/动作活动行（可折叠，放在回复上方）
    let activityBox = null;
    const activityLines = [];
    const addActivity = line => {
      activityLines.push(line);
      if (!activityBox) {
        activityBox = reply.createEl('details', { cls: 'wb-activity' });
        activityBox.createEl('summary', { text: '活动' });
        activityBox.bodyEl = activityBox.createEl('div');
      }
      activityBox.bodyEl.textContent = activityLines.slice(-12).join('\n');
      activityBox.open = true;
    };
    this.sendBtn.setText('停止');
    this.sendBtn.onclick = () => {
      if (this.handle) {
        this.handle.abort();
        done = true;
        if (timer) window.clearInterval(timer);
        setStatus('已停止');
      }
    };
    const self = this;
    const cwd = this.plugin.getVaultBase();
    this.handle = this.plugin.client.send(this.sessionId, prompt, cwd, {
      onNotice(msg) { new obsidian.Notice(msg); if (self.modelSelect) { self.modelSelect.value = ''; } },
      onSession(id) { self.sessionId = id; },
      onText(t) {
        answerText += t;
        answer.textContent = answerText;
        setStatus('回复中');
        self.logEl.scrollTop = self.logEl.scrollHeight;
      },
      onThinking(t) {
        thinkingText += t;
        setStatus('思考中');
        if (!s.showThinking) return;
        if (!thinkBox) {
          thinkBox = answer.createEl('details', { cls: 'wb-think' });
          thinkBox.createEl('summary', { text: '思考过程' });
          thinkBox.bodyEl = thinkBox.createEl('div');
        }
        thinkBox.bodyEl.textContent = thinkingText;
      },
      onTool(name) {
        addActivity('调用工具: ' + name);
        setStatus('执行工具', name);
      },
      onError(msg) {
        done = true;
        errHappened = true;
        if (timer) window.clearInterval(timer);
        answer.addClass('wb-error');
        if (!answerText) answer.setText('错误: ' + msg); else answer.createEl('div', { cls: 'wb-inline-err', text: '⚠ ' + msg });
        setStatus('出错');
      },
      onDone() { done = true; if (timer) window.clearInterval(timer); setStatus('完成'); },
      onClose() {
        done = true;
        if (timer) window.clearInterval(timer);
        if (!answerText && !errHappened) setStatus('已结束');
        self.handle = null;
        self.sendBtn.setText('发送');
        self.sendBtn.onclick = () => self.submit();
        if (answerText) {
          const actions = reply.createDiv('wb-actions');
          actions.createEl('button', { text: '复制' }).onclick = async () => { await navigator.clipboard.writeText(answerText); new obsidian.Notice('已复制'); };
          actions.createEl('button', { text: '插入到光标处' }).onclick = () => {
            const v = self.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
            if (!v) { new obsidian.Notice('请先打开一篇笔记'); return; }
            v.editor.replaceRange(answerText, v.editor.getCursor());
            new obsidian.Notice('已插入');
          };
        }
      },
    });
  }
  onClose() { if (this.handle) this.handle.abort(); }
}

// ---------- 插件入口 ----------
module.exports = class WorkBuddyChatPlugin extends obsidian.Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.client = new Client(this);
    this.registerView(VIEW_TYPE, leaf => new ChatView(leaf, this));
    this.addRibbonIcon('bot', '打开 WorkBuddy 对话', () => this.activateView());
    this.addCommand({ id: 'open-chat', name: '打开 WorkBuddy 对话', callback: () => this.activateView() });
    this.addCommand({
      id: 'send-note', name: '把当前笔记发给 WorkBuddy',
      checkCallback: checking => {
        const v = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
        if (!v || !v.file) return false;
        if (!checking) {
          this.activateView().then(view => {
            if (view && view.inputEl) view.inputEl.value = '请分析这篇笔记: ' + v.file.path;
          });
        }
        return true;
      },
    });
    this.addSettingTab(new SettingTab(this.app, this));
    // 启动后自动把视图加到右侧边栏（Obsidian 布局就绪后）
    this.app.workspace.onLayoutReady(() => { this.activateView(); });
  }
  async activateView() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      const right = ws.getRightLeaf(false);
      if (!right) return null;
      await right.setViewState({ type: VIEW_TYPE, active: true });
      leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    }
    if (leaf) ws.revealLeaf(leaf);
    return leaf ? leaf.view : null;
  }
  getVaultBase() {
    const a = this.app.vault.adapter;
    return a && typeof a.getBasePath === 'function' ? a.getBasePath() : '';
  }
  async saveSettings() { await this.saveData(this.settings); }
};
