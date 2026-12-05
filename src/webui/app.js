/**
 * 使用统计 UI（零依赖）。
 * 路由：#/logs 使用日志；#/keys API Key 统计；#/keys/<key> 钻取某 key 的日志。
 */
(() => {
  'use strict';

  const TOKEN_KEY = 'ccProxyAdminToken';
  const THEME_KEY = 'ccProxyTheme';
  const AUTO_REFRESH_MS = 5000;
  const state = {
    view: 'logs', key: '', outcome: '', model: '', since: '',
    offset: 0, limit: 100, auto: false, timer: null,
    settingsLoaded: false, settingsSaving: false,
    /** 月度统计页当前选中的月份（YYYY-MM）；空串 = 用后端返回的最新月份。 */
    month: '',
  };

  const $ = (id) => document.getElementById(id);

  // ── token 处理 ─────────────────────────────────────
  function token() { return sessionStorage.getItem(TOKEN_KEY) || ''; }

  // 凭证只经页面输入框写入 sessionStorage；不从 URL 读取 ——
  // ?token= 会留在浏览器历史与反向代理访问日志里，等同把管理令牌写进明文日志。
  function initToken() {
    const input = $('token-input');
    if (input && token()) input.placeholder = 'adminToken（已保存，可覆盖）';
  }

  function showAuth() {
    $('auth-bar').hidden = false;
    $('token-input').focus();
  }

  // ── API ────────────────────────────────────────────
  async function api(path, params = {}, body) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== '' && v !== undefined && v !== null) qs.set(k, String(v));
    }
    const q = qs.toString();
    const headers = {};
    if (token()) headers['x-admin-token'] = token();
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(path + (q ? `?${q}` : ''), {
      headers,
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) { showAuth(); throw new Error('需要 adminToken'); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // 鉴权通过后收起输入条：否则它会一直占着页面顶部（见 styles.css 的 [hidden] 规则）
    const authBar = $('auth-bar');
    if (authBar) authBar.hidden = true;
    return res.json();
  }

  // ── DOM helpers ────────────────────────────────────
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'title') node.title = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  function cells(tag, list) {
    return list.map(([text, cls]) => el(tag, { class: cls || '', text }));
  }

  // ── 格式化 ─────────────────────────────────────────
  const fmtInt = (n) => Number(n || 0).toLocaleString('zh-CN');
  const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '-');
  const fmtMs = (ms) => (!ms ? '-' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`);
  const fmtPct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
  const fmtEffort = (e) => e || '默认';
  const fmtCost = (c) => (typeof c === 'number'
    ? `$${c < 0.01 ? c.toFixed(6) : c.toFixed(4)}`
    : '-');

  /** 未定价记录数提示：费用合计只统计已定价记录，缺口必须让用户看见。 */
  const fmtUnpriced = (n) => (n ? `（${fmtInt(n)} 条未定价）` : '');

  /**
   * 总 token = 输入 + 输出。输入已含缓存命中（CC 的 usage.inputTokens 是含缓存的总数），
   * 所以 cachedTokens 不再单独相加，否则会重复计。
   */
  const fmtTotalTokens = (o) => fmtInt(Number(o.inputTokens || 0) + Number(o.outputTokens || 0));

  /** 费用单元格：badge 样式（与结果列一致），金额 + 未定价条数。 */
  const fmtCostCell = (cost, unpriced) => el('td', {
    class: 'num',
    title: '按模型目录定价估算，非账单扣费',
  }, costBadge(cost) + (unpriced ? ` (${fmtInt(unpriced)} 未定价)` : ''));

  /** 费用 badge：与结果列 badge 同款胶囊样式，让费用列一眼可辨。 */
  function costBadge(cost) {
    const text = typeof cost === 'number' ? `$${cost < 0.01 ? cost.toFixed(6) : cost.toFixed(4)}` : '-';
    return el('span', { class: 'badge cost', text });
  }

  function outcomeBadge(outcome) {
    const map = {
      ok: ['ok', '成功'],
      failed: ['fail', '失败'],
      client_aborted: ['abort', '中断'],
    };
    const [cls, label] = map[outcome] || ['', outcome];
    return el('span', { class: `badge ${cls}`, text: label });
  }

  // ── 错误条 ─────────────────────────────────────────
  let errorTimer = null;
  function showError(err) {
    const bar = $('error-bar');
    bar.textContent = err ? String(err.message || err) : '';
    bar.hidden = !err;
    if (errorTimer) clearTimeout(errorTimer);
    if (err) errorTimer = setTimeout(() => { bar.hidden = true; }, 6000);
  }

  function setStatus(text) { $('status-line').textContent = text; }

  // ── 路由 ───────────────────────────────────────────
  // 路由只负责 view 与 hash 里携带的 key，不碰过滤条件与分页：
  // 过滤器与分页按钮都只改 state，若在这里重置 offset / 清空 key，翻页与筛选会立刻被覆盖。
  function parseRoute() {
    const raw = location.hash.replace(/^#\/?/, '');
    const parts = raw.split('/').filter(Boolean).map((p) => {
      try { return decodeURIComponent(p); } catch { return p; }
    });
    if (parts[0] === 'keys' && parts.length > 1) {
      state.view = 'logs';
      state.key = parts.slice(1).join('/');
    } else if (parts[0] === 'keys') {
      state.view = 'keys';
    } else if (parts[0] === 'monthly') {
      state.view = 'monthly';
      // 月份从 hash 里读，刷新页面保持当前选择；非法值交给后端 400 兜底
      state.month = parts[1] || '';
    } else {
      // 点「使用日志」tab（#/logs）= 回到全量视图；下拉筛选不走路由，因此不会误清
      state.view = 'logs';
      state.key = '';
    }
  }

  function syncTabs() {
    document.querySelectorAll('.tabs a').forEach((a) => {
      a.classList.toggle('active', a.dataset.tab === state.view);
    });
  }

  async function renderCurrentView() {
    syncTabs();
    stopAuto();
    try {
      let settingsError = null;
      if (!state.settingsLoaded) {
        try {
          const settings = await api('/api/admin/ui/settings');
          state.auto = settings.autoRefresh;
          state.settingsLoaded = true;
        } catch (error) {
          state.auto = false;
          settingsError = new Error(`读取自动刷新设置失败：${error.message}`);
        }
      }
      if (state.view === 'keys') await renderKeysPage();
      else if (state.view === 'monthly') await renderMonthlyPage();
      else await renderLogsPage();
      showError(settingsError);
    } catch (e) {
      showError(e);
    }
    if (state.view === 'logs' && state.auto && !state.settingsSaving) startAuto();
  }

  /** hash 真正变化（含首次进入、钻取跳转）才重置分页。 */
  async function onHashChange() {
    parseRoute();
    state.offset = 0;
    await renderCurrentView();
  }

  // ── 使用日志页 ─────────────────────────────────────
  function updateModelOptions(select, summary) {
    const models = [...new Set(summary.keys.flatMap((k) => k.byModel.map((m) => m.model)))]
      .filter((model) => model && model !== '(unknown)').sort();
    const signature = JSON.stringify([models, state.model]);
    if (select.dataset.models === signature) return;
    select.replaceChildren(
      el('option', { value: '', text: '全部模型' }),
      ...models.map((model) => el('option', { value: model, text: model })),
    );
    // 日志淘汰后保留当前筛选条件，但不把已消失的模型作为可选项。
    if (state.model && !models.includes(state.model)) {
      select.append(el('option', {
        value: state.model, text: `${state.model}（无保留日志）`, disabled: true,
      }));
    }
    select.value = state.model;
    select.dataset.models = signature;
  }

  function buildFilters(keys, summary) {
    const keySelect = el('select', {
      id: 'f-key',
      onchange: (e) => { state.key = e.target.value; state.offset = 0; refreshLogData().catch(showError); },
    },
      el('option', { value: '', text: '全部 Key' }),
      ...keys.map((k) => el('option', { value: k, text: k, selected: k === state.key })),
    );

    const outcomeSelect = el('select', {
      id: 'f-outcome',
      onchange: (e) => { state.outcome = e.target.value; state.offset = 0; refreshLogData().catch(showError); },
    },
      el('option', { value: '', text: '全部结果' }),
      el('option', { value: 'ok', text: '成功', selected: state.outcome === 'ok' }),
      el('option', { value: 'failed', text: '失败', selected: state.outcome === 'failed' }),
      el('option', { value: 'client_aborted', text: '中断', selected: state.outcome === 'client_aborted' }),
    );

    const modelSelect = el('select', {
      id: 'f-model',
      onchange: (e) => { state.model = e.target.value; state.offset = 0; refreshLogData().catch(showError); },
    });
    updateModelOptions(modelSelect, summary);

    const sinceInput = el('input', {
      id: 'f-since', type: 'datetime-local', value: state.since,
      onchange: (e) => {
        state.since = e.target.value ? new Date(e.target.value).toISOString() : '';
        state.offset = 0; refreshLogData().catch(showError);
      },
    });

    const autoBox = el('input', {
      id: 'f-auto', type: 'checkbox', checked: state.auto, disabled: state.settingsSaving,
      onchange: (e) => { saveAutoRefresh(e.target); },
    });

    return el('div', { class: 'filters' },
      el('label', {}, 'API Key', keySelect),
      el('label', {}, '结果', outcomeSelect),
      el('label', {}, '模型', modelSelect),
      el('label', {}, '起始时间', sinceInput),
      el('label', { class: 'check' }, autoBox, `自动刷新（${AUTO_REFRESH_MS / 1000}s）`),
      el('button', {
        type: 'button', class: 'export', title: '下载当前筛选条件下的全部记录（CSV，不分页）',
        onclick: (e) => exportCsv(e.currentTarget).catch(showError),
      }, '下载 CSV'),
    );
  }

  function logTable(records) {
    const head = el('tr', {},
      ...cells('th', [['时间'], ['Key'], ['端点'], ['模型'], ['思考深度'], ['流式', 'num'], ['状态', 'num'],
        ['结果'], ['输入', 'num'], ['输出', 'num'], ['缓存', 'num'], ['费用', 'num'], ['耗时', 'num'], ['IP'], ['User-Agent']]),
    );
    const rows = records.map((r) => el('tr', {},
      el('td', { class: 'mono', text: fmtTime(r.ts) }),
      el('td', { class: 'mono', text: r.key }),
      el('td', { class: 'mono', text: r.endpoint }),
      el('td', { class: 'truncate', title: r.model, text: r.model || '-' }),
      el('td', { class: 'truncate', title: r.effort || '未指定，使用上游默认', text: fmtEffort(r.effort) }),
      el('td', { class: 'num', text: r.stream ? '是' : '否' }),
      el('td', { class: 'num', text: String(r.status || '-') }),
      el('td', {}, outcomeBadge(r.outcome)),
      el('td', { class: 'num', text: fmtInt(r.inputTokens) }),
      el('td', { class: 'num', text: fmtInt(r.outputTokens) }),
      el('td', { class: 'num', text: fmtInt(r.cachedTokens) }),
      el('td', { class: 'num', title: '按模型目录定价估算，非账单扣费；DeepSeek 系列已按北京时间高峰/非高峰计费' }, costBadge(r.costUsd)),
      el('td', { class: 'num', text: fmtMs(r.durationMs) }),
      el('td', { class: 'mono', text: r.clientIp || '-' }),
      el('td', { class: 'truncate', title: r.userAgent || '', text: r.userAgent || '-' }),
    ));
    return el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...rows)));
  }

  /** 跳到第 n 页（1 起）。越界由 pager 的钳制保证不会发生。 */
  function goToPage(n) {
    state.offset = Math.max(0, (n - 1) * state.limit);
    refreshLogData().catch(showError);
  }

  /**
   * 页码序列：始终含首页与末页，当前页左右各 1 页，中间空缺用 '…' 占位。
   * 例：共 10 页、当前第 5 页 → 1 … 4 5 6 … 10；共 3 页 → 1 2 3。
   */
  function pageNumbers(current, totalPages) {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const out = [1];
    const start = Math.max(2, current - 1);
    const end = Math.min(totalPages - 1, current + 1);
    if (start > 2) out.push('…');
    for (let i = start; i <= end; i++) out.push(i);
    if (end < totalPages - 1) out.push('…');
    out.push(totalPages);
    return out;
  }

  function pager(total) {
    const totalPages = Math.max(1, Math.ceil(total / state.limit));
    // 过滤后总数变小可能让 offset 越界：钳制到有效页，避免出现空白页
    let current = Math.floor(state.offset / state.limit) + 1;
    if (current > totalPages) {
      current = totalPages;
      state.offset = (totalPages - 1) * state.limit;
    }

    const pages = pageNumbers(current, totalPages).map((p) => (
      p === '…'
        ? el('span', { class: 'page-gap', text: '…' })
        : el('button', {
          type: 'button',
          class: 'page-num' + (p === current ? ' active' : ''),
          text: String(p),
          title: `第 ${p} 页`,
          onclick: () => { if (p !== current) goToPage(p); },
        })
    ));

    return el('div', { class: 'pager' },
      el('span', { class: 'page-nav' },
        el('button', {
          type: 'button', class: 'page-arrow', 'aria-label': '上一页',
          disabled: current <= 1, text: '‹',
          onclick: () => goToPage(current - 1),
        }),
        ...pages,
        el('button', {
          type: 'button', class: 'page-arrow', 'aria-label': '下一页',
          disabled: current >= totalPages, text: '›',
          onclick: () => goToPage(current + 1),
        }),
      ),
      el('span', { class: 'pager-size', text: `每页 ${state.limit}` }),
    );
  }

  function renderLogZone(zone, data) {
    const s = data.summary || { costUsd: 0, pricedRecords: 0, unpricedRecords: 0, inputTokens: 0, outputTokens: 0 };
    zone.replaceChildren(
      el('div', { class: 'filter-chip', id: 'cost-chip' },
        `当前筛选合计费用：${fmtCost(s.costUsd)}${fmtUnpriced(s.unpricedRecords)}`,
        ` · 总 Tokens：${fmtTotalTokens(s)}`,
        ` · 共 ${fmtInt(data.total)} 条记录`),
      data.records.length ? logTable(data.records) : el('div', { class: 'table-wrap empty', text: '暂无使用记录' }),
      pager(data.total),
    );
  }

  /** 过滤提示条：仅在按 key 过滤时出现。 */
  function filterChipNode() {
    if (!state.key) return null;
    return el('div', { class: 'filter-chip', id: 'filter-chip' },
      `当前过滤：${state.key}`,
      el('button', {
        type: 'button', text: '✕ 清除',
        onclick: () => {
          state.key = ''; state.offset = 0;
          if (location.hash === '#/logs') renderCurrentView(); else location.hash = '#/logs';
        },
      }),
    );
  }

  /** 让过滤提示条与 state.key 保持一致（下拉改选 key 后数据区刷新，提示条也要跟着变）。 */
  function syncFilterChip() {
    const old = $('filter-chip');
    const next = filterChipNode();
    if (old && next) { old.replaceWith(next); return; }
    if (old) { old.remove(); return; }
    if (next) {
      const zone = $('log-zone');
      if (zone) zone.before(next);
    }
  }

  /**
   * 持久化状态文案。三态必须区分清楚：
   * - active：正常写盘
   * - disabled：运行期故障降级 —— 文件仍在、重启仍会回灌，不能说成「仅内存」
   * - off：未配置，纯内存
   */
  function persistLabel(persist) {
    if (!persist || !persist.state) return '持久化状态未知';
    if (persist.state === 'active') return `持久化 ${persist.file}`;
    if (persist.state === 'disabled') return `持久化已降级（写入失败，文件仍保留：${persist.file}）`;
    return '仅内存（重启清空）';
  }

  /** 状态栏：记录数 + 持久化目标。 */
  function statusLine(data) {
    return `已刷新 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
      + ` · 记录 ${fmtInt(data.recordCount)}/${fmtInt(data.maxRecords)}`
      + ` · ${persistLabel(data.persist)}`;
  }

  // 请求世代号：后发请求的结果才允许落地，避免连点筛选时旧响应覆盖新结果
  let reqSeq = 0;

  /** 日志页统一的筛选参数：表格与 CSV 导出必须用同一组条件，否则导出内容与页面对不上。 */
  function logFilterParams() {
    return { key: state.key, outcome: state.outcome, model: state.model, since: state.since };
  }

  /**
   * 只刷新数据区（表格 + 分页），不重建过滤栏 ——
   * 自动刷新若整体重建 DOM，用户正在操作的筛选控件会丢失焦点。
   */
  async function refreshLogData() {
    const gen = ++reqSeq;
    const [data, summary] = await Promise.all([
      api('/api/admin/usage/records', { ...logFilterParams(), limit: state.limit, offset: state.offset }),
      api('/api/admin/usage/summary'),
    ]);
    if (gen !== reqSeq) return;   // 期间已有更新的请求发出，丢弃本次结果
    const zone = $('log-zone');
    if (!zone) return;            // 已切到其它页面
    const modelSelect = $('f-model');
    if (modelSelect) updateModelOptions(modelSelect, summary);
    renderLogZone(zone, data);
    syncFilterChip();
    setStatus(statusLine(data));
  }

  async function renderLogsPage() {
    const view = $('view');
    const summary = await api('/api/admin/usage/summary');
    const keys = summary.keys.map((k) => k.key);
    const data = await api('/api/admin/usage/records', { ...logFilterParams(), limit: state.limit, offset: state.offset });

    const parts = [buildFilters(keys, summary)];
    const chip = filterChipNode();
    if (chip) parts.push(chip);
    const zone = el('div', { id: 'log-zone' });
    renderLogZone(zone, data);
    parts.push(zone);
    view.replaceChildren(...parts);
    setStatus(statusLine(data));
  }

  /**
   * 下载当前筛选范围内的全部记录（CSV，不分页）。
   * 不能复用 api()：它按 JSON 解析；token 只走请求头，所以也不能用 <a href> 直接触发下载。
   */
  async function exportCsv(btn) {
    btn.disabled = true;
    try {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(logFilterParams())) if (v) qs.set(k, v);
      const headers = {};
      if (token()) headers['x-admin-token'] = token();
      const res = await fetch(`/api/admin/usage/export?${qs}`, { headers });
      if (res.status === 401) { showAuth(); throw new Error('需要 adminToken'); }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const name = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'usage-logs.csv';
      const url = URL.createObjectURL(await res.blob());
      // 部分浏览器要求锚点已挂载才触发下载
      const a = el('a', { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      // click 后浏览器才异步读取 blob，立即 revoke 会中断下载
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } finally {
      btn.disabled = false;
    }
  }

  // ── API Key 统计页 ─────────────────────────────────
  function summaryCards(totals, keyCount) {
    const card = (label, value) => el('div', { class: 'card' },
      el('div', { class: 'label', text: label }),
      el('div', { class: 'value', text: value }),
    );
    return el('div', { class: 'cards' },
      card('API Key 数', fmtInt(keyCount)),
      card('总请求', fmtInt(totals.requests)),
      card('成功率', `${fmtPct(totals.ok, totals.requests)}（失败 ${fmtInt(totals.failed)} / 中断 ${fmtInt(totals.aborted)}）`),
      card('输入 tokens', fmtInt(totals.inputTokens)),
      card('输出 tokens', fmtInt(totals.outputTokens)),
      card('总 Tokens', fmtTotalTokens(totals)),
      card('平均耗时', fmtMs(totals.avgDurationMs)),
      card('总费用（估算）', `${fmtCost(totals.costUsd)}${fmtUnpriced(totals.unpricedRequests)}`),
    );
  }

  function keyTable(keys) {
    const head = el('tr', {},
      ...cells('th', [['API Key'], ['请求', 'num'], ['成功率', 'num'], ['输入', 'num'], ['输出', 'num'],
        ['缓存', 'num'], ['总 Tokens', 'num'], ['费用', 'num'], ['平均耗时', 'num'], ['最后活跃'], ['模型']]),
    );
    const rows = keys.map((k) => el('tr', {
      class: 'clickable',
      title: '点击查看该 Key 的使用日志',
      onclick: () => { location.hash = `#/keys/${encodeURIComponent(k.key)}`; },
    },
      el('td', { class: 'mono', text: k.key }),
      el('td', { class: 'num', text: fmtInt(k.requests) }),
      el('td', { class: 'num', text: fmtPct(k.ok, k.requests) }),
      el('td', { class: 'num', text: fmtInt(k.inputTokens) }),
      el('td', { class: 'num', text: fmtInt(k.outputTokens) }),
      el('td', { class: 'num', text: fmtInt(k.cachedTokens) }),
      el('td', { class: 'num', text: fmtTotalTokens(k) }),
      fmtCostCell(k.costUsd, k.unpricedRequests),
      el('td', { class: 'num', text: fmtMs(k.avgDurationMs) }),
      el('td', { class: 'mono', text: fmtTime(k.lastSeen) }),
      el('td', { class: 'truncate', title: k.byModel.map((m) => `${m.model} ×${m.requests}`).join(', '), text: k.byModel.map((m) => m.model).join(', ') || '-' }),
    ));
    return el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...rows)));
  }

  /** 跨 Key 汇总每个模型的请求数与费用，按费用降序 —— 一眼看出钱花在哪个模型上。 */
  function modelCostTable(keys) {
    const agg = new Map();
    for (const k of keys) {
      for (const m of k.byModel) {
        let x = agg.get(m.model);
        if (!x) {
          x = {
            model: m.model, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
            costUsd: 0, unpricedRequests: 0,
          };
          agg.set(m.model, x);
        }
        x.requests += m.requests;
        x.inputTokens += m.inputTokens;
        x.outputTokens += m.outputTokens;
        x.cachedTokens += m.cachedTokens;
        x.costUsd += m.costUsd || 0;
        x.unpricedRequests += m.unpricedRequests || 0;
      }
    }
    const rows = [...agg.values()].sort((a, b) => b.costUsd - a.costUsd);
    const head = el('tr', {}, ...cells('th', [['模型'], ['请求', 'num'], ['输入', 'num'],
      ['输出', 'num'], ['缓存', 'num'], ['费用', 'num']]));
    const body = rows.map((m) => el('tr', {},
      el('td', { class: 'truncate', title: m.model, text: m.model }),
      el('td', { class: 'num', text: fmtInt(m.requests) }),
      el('td', { class: 'num', text: fmtInt(m.inputTokens) }),
      el('td', { class: 'num', text: fmtInt(m.outputTokens) }),
      el('td', { class: 'num', text: fmtInt(m.cachedTokens) }),
      fmtCostCell(m.costUsd, m.unpricedRequests),
    ));
    return el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...body)));
  }

  async function renderKeysPage() {
    const summary = await api('/api/admin/usage/summary');
    const view = $('view');
    const parts = [summaryCards(summary.totals, summary.keys.length)];
    parts.push(summary.keys.length
      ? keyTable(summary.keys)
      : el('div', { class: 'table-wrap empty', text: '暂无数据：有请求经过代理后这里会出现统计' }));
    if (summary.keys.length) {
      parts.push(el('h2', { class: 'section-title', text: '按模型费用明细' }));
      parts.push(modelCostTable(summary.keys));
    }
    view.replaceChildren(...parts);
    setStatus(statusLine(summary));
  }

  // ── 月度统计页 ─────────────────────────────────────
  /** 把 `2026-11` 渲染成「2026 年 11 月」；非法值原样返回。 */
  function fmtMonth(m) {
    const hit = /^(\d{4})-(\d{2})$/.exec(m || '');
    return hit ? `${hit[1]} 年 ${Number(hit[2])} 月` : (m || '-');
  }

  /** 月份下拉框：切换时写回 hash，由路由统一驱动重渲染。 */
  function monthSelect(months, current) {
    return el('label', {}, '月份',
      el('select', {
        id: 'f-month',
        onchange: (e) => { location.hash = `#/monthly/${encodeURIComponent(e.target.value)}`; },
      },
        ...months.map((m) => el('option', {
          value: m, text: fmtMonth(m), selected: m === current,
        })),
      ),
    );
  }

  async function renderMonthlyPage() {
    const view = $('view');
    const list = await api('/api/admin/usage/months');
    const months = list.months || [];
    if (!months.length) {
      view.replaceChildren(el('div', { class: 'table-wrap empty', text: '暂无使用记录' }));
      setStatus(statusLine(list));
      return;
    }
    // 默认展示当前月：后端返回的列表已按倒序排好，首项即最新的有数据月份；
    // 若当前月没有数据但仍在窗口内，后端也会把它放进列表（listAvailableMonths 保证）。
    const month = months.includes(state.month) ? state.month : months[0];
    state.month = month;

    const data = await api('/api/admin/usage/monthly', { month });
    const parts = [
      el('div', { class: 'filters' }, monthSelect(months, month)),
      el('div', { class: 'filter-chip', id: 'month-chip' },
        `${fmtMonth(month)} 汇总${data.totals.requests ? '' : '（该月无请求）'}`),
      summaryCards(data.totals, data.keys.length),
    ];
    if (data.keys.length) {
      parts.push(keyTable(data.keys));
      parts.push(el('h2', { class: 'section-title', text: '按模型费用明细' }));
      parts.push(modelCostTable(data.keys));
    } else {
      parts.push(el('div', { class: 'table-wrap empty', text: '该月暂无使用记录' }));
    }
    view.replaceChildren(...parts);
    setStatus(statusLine(data));
  }

  // ── 自动刷新 ───────────────────────────────────────
  async function saveAutoRefresh(box) {
    if (state.settingsSaving) return;
    state.settingsSaving = true;
    box.disabled = true;
    stopAuto();
    try {
      const settings = await api('/api/admin/ui/settings', {}, { autoRefresh: box.checked });
      state.auto = settings.autoRefresh;
      state.settingsLoaded = true;
    } catch (error) {
      showError(new Error(`保存自动刷新设置失败：${error.message}`));
    } finally {
      state.settingsSaving = false;
      // 保存期间可能切换了页面，更新当前控件而不是已被移除的旧节点。
      const current = $('f-auto');
      if (current) {
        current.checked = state.auto;
        current.disabled = false;
      }
      if (state.auto && state.view === 'logs') startAuto();
    }
  }

  function startAuto() {
    stopAuto();
    state.timer = setInterval(() => {
      if (document.hidden) return;
      if (state.view !== 'logs') return;
      refreshLogData().catch(showError);
    }, AUTO_REFRESH_MS);
  }

  function stopAuto() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  // ── 启动 ───────────────────────────────────────────
  function boot() {
    initToken();
    // 初始主题已由 <head> 内联脚本写入 data-theme（手动选择优先，否则跟随系统），这里只同步按钮状态
    const themeBtn = $('theme-btn');
    themeBtn.setAttribute('aria-pressed', String(document.documentElement.dataset.theme === 'dark'));
    themeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem(THEME_KEY, next);
      themeBtn.setAttribute('aria-pressed', String(next === 'dark'));
    });
    $('refresh-btn').addEventListener('click', () => renderCurrentView());
    $('token-save').addEventListener('click', () => {
      const v = $('token-input').value.trim();
      if (v) sessionStorage.setItem(TOKEN_KEY, v);
      else sessionStorage.removeItem(TOKEN_KEY);
      $('token-input').value = '';
      renderCurrentView();
    });
    window.addEventListener('hashchange', onHashChange);
    // 页脚只说通用事实，不写死路径：实际路径与状态由状态栏的三态文案给出
    // （运维可能把 usagePersistFile 改到别处，或处于降级 / 纯内存模式）
    const foot = $('foot-note');
    if (foot) {
      foot.textContent = '记录仅包含元数据与 token 统计，不保存请求 / 响应正文。'
        + '持久化状态与目标文件见右上角状态栏。';
    }
    // 首次进入无 hash 时补上 #/logs（会触发 hashchange 完成首次渲染），否则直接渲染当前 hash
    if (!location.hash) {
      location.hash = '#/logs';
    } else {
      onHashChange();
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
