/* 识菌 · 前端逻辑
   - 拍照 / 相册 / 实时取景三种入口
   - 前端压缩图片并提取粗特征（供离线演示引擎使用）
   - 结果以底部弹层呈现，历史记录仅存本机 */

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const HISTORY_KEY = 'shijun.history.v1';
  const THEME_KEY = 'shijun.theme';
  const MAX_SIDE = 1280;
  const HISTORY_LIMIT = 8;

  const SAFETY = {
    deadly:  { label: '剧毒 · 可致命', cls: 'deadly',  color: '--danger' },
    toxic:   { label: '有毒',          cls: 'toxic',   color: '--danger' },
    caution: { label: '需谨慎处理',    cls: 'caution', color: '--warn' },
    edible:  { label: '公认可食',      cls: 'edible',  color: '--safe' },
    unknown: { label: '无法判断',      cls: 'unknown', color: '--ink-3' },
  };

  const state = {
    stream: null,
    facing: 'environment',
    controller: null,
    lastResult: null,
    lastPhoto: '',
  };

  const esc = (value) => String(value == null ? '' : value)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  /* ---------------- 主题 ---------------- */
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved || (prefersDark ? 'dark' : 'light'));
    $('themeBtn').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      localStorage.setItem(THEME_KEY, next);
    });
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0e1412' : '#f6f3ec');
  }

  /* ---------------- 引擎状态 ---------------- */
  async function checkEngine() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const data = await res.json();
      if (data.engine === 'demo') {
        $('engineNoticeText').textContent = data.notice || '当前为演示模式，识别结果不具备参考价值。';
        $('engineNotice').hidden = false;
      } else if (data.engine === 'vision') {
        $('engineNotice').hidden = true;
      }
    } catch (_) {
      $('engineNoticeText').textContent = '无法连接本地服务，请确认 server.py 正在运行。';
      $('engineNotice').hidden = false;
    }
  }

  /* ---------------- 图像处理 ---------------- */
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片读取失败'));
      img.src = src;
    });
  }

  function hueOf(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    if (d === 0) return 0;
    let h;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  }

  // 采样统计：平均色、亮度、饱和度、主色相、纹理密度
  function extractStats(ctx, w, h) {
    const { data } = ctx.getImageData(0, 0, w, h);
    const step = Math.max(1, Math.floor(Math.min(w, h) / 120));
    let count = 0, sr = 0, sg = 0, sb = 0, lum = 0, sat = 0, detail = 0, dcount = 0;
    let hx = 0, hy = 0;

    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const l = (mx + mn) / 2;
        const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1) || 1);

        sr += r; sg += g; sb += b; lum += l; sat += s; count += 1;

        if (s > 0.08) {
          const hue = hueOf(r, g, b) * Math.PI / 180;
          hx += Math.cos(hue) * s;
          hy += Math.sin(hue) * s;
        }

        const ix = (y * w + Math.min(x + step, w - 1)) * 4;
        const iy = (Math.min(y + step, h - 1) * w + x) * 4;
        detail += Math.abs(data[i] - data[ix]) + Math.abs(data[i] - data[iy]);
        dcount += 2;
      }
    }

    const hue = (Math.atan2(hy, hx) * 180 / Math.PI + 360) % 360;
    const n = Math.max(1, count);
    return {
      r: +(sr / n).toFixed(3),
      g: +(sg / n).toFixed(3),
      b: +(sb / n).toFixed(3),
      lum: +(lum / n).toFixed(3),
      sat: +(sat / n).toFixed(3),
      hue: +hue.toFixed(1),
      detail: +Math.min(1, (detail / Math.max(1, dcount)) / 255 * 2.5).toFixed(3),
      w, h,
    };
  }

  function makeThumb(canvas, size) {
    const scale = Math.min(1, size / Math.max(canvas.width, canvas.height));
    const c = document.createElement('canvas');
    c.width = Math.round(canvas.width * scale);
    c.height = Math.round(canvas.height * scale);
    c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.62);
  }

  async function prepareImage(file) {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await loadImage(objectUrl);
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);

      return {
        dataUrl: canvas.toDataURL('image/jpeg', 0.84),
        thumb: makeThumb(canvas, 320),
        stats: extractStats(ctx, w, h),
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  /* ---------------- 识别流程 ---------------- */
  async function runIdentify(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      showError('请选择图片文件。');
      return;
    }

    openScan();
    state.controller = new AbortController();

    try {
      const prep = await prepareImage(file);
      $('scanImg').src = prep.dataUrl;
      $('scanStatus').textContent = '正在分析形态特征';

      const request = fetch('/api/identify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: prep.dataUrl, stats: prep.stats }),
        signal: state.controller.signal,
      }).then(async (res) => {
        const data = await res.json().catch(() => ({ ok: false, error: '服务返回格式异常' }));
        if (!res.ok || !data.ok) throw new Error(data.error || '识别失败');
        return data;
      });

      $('scanStatus').textContent = '正在比对菌种特征库';
      const [result] = await Promise.all([request, wait(900)]);

      closeScan();
      renderResult(result, prep.dataUrl);
      saveHistory(result, prep.thumb);
    } catch (err) {
      closeScan();
      if (err && err.name === 'AbortError') return;
      showError(err && err.message ? err.message : '识别失败，请重试。');
    } finally {
      state.controller = null;
    }
  }

  function openScan() {
    $('scanLayer').hidden = false;
    $('scanImg').removeAttribute('src');
    $('scanStatus').textContent = '正在压缩图片';
  }

  function closeScan() {
    $('scanLayer').hidden = true;
  }

  /* ---------------- 结果渲染 ---------------- */
  function renderResult(data, photoUrl) {
    state.lastResult = data;
    state.lastPhoto = photoUrl || '';
    const body = $('sheetBody');
    body.innerHTML = buildResultHtml(data, photoUrl);
    openSheet();
    animateRing(data.confidence);
  }

  function buildResultHtml(data, photoUrl) {
    if (data.is_fungus === false) {
      return `
        <div class="state-block">
          <h3>画面里没有找到菌类</h3>
          <p>${esc(data.advice || '请靠近菌盖重新拍摄，让子实体占据画面主要区域。')}</p>
          ${photoUrl ? `<img class="res-photo" src="${esc(photoUrl)}" alt="拍摄的原图">` : ''}
          <div class="sheet-actions"><button class="btn-primary" data-act="retake" type="button">重新拍摄</button></div>
        </div>`;
    }

    const safety = SAFETY[data.safety] || SAFETY.unknown;
    const color = cssVar(safety.color) || '#7c8b83';
    const conf = Math.round((data.confidence || 0) * 100);

    const features = (data.features || []).length
      ? `<div class="block"><h4>可见特征</h4><div class="chips">${
          data.features.map((f) => `<span class="chip">${esc(f)}</span>`).join('')
        }</div></div>`
      : '';

    const lookalikes = (data.lookalikes || []).length
      ? `<div class="block"><h4>易混淆种类</h4>${
          data.lookalikes.map((lk) => {
            const risky = /毒|鹅膏|盔孢伞|致命|死亡/.test((lk.name_cn || '') + (lk.risk || ''));
            return `<div class="lookalike">
              <span class="mark${risky ? '' : ' calm'}">${risky ? '!' : '·'}</span>
              <div class="lookalike-txt">
                <div class="lookalike-name">${esc(lk.name_cn || '未知')}${
                  lk.name_latin ? ` <i>${esc(lk.name_latin)}</i>` : ''
                }</div>
                ${lk.risk ? `<div class="lookalike-risk">${esc(lk.risk)}</div>` : ''}
              </div>
            </div>`;
          }).join('')
        }</div>`
      : '';

    const habitat = data.habitat
      ? `<div class="block"><h4>生长环境</h4><p>${esc(data.habitat)}</p></div>`
      : '';

    const toxin = data.toxin
      ? `<div class="block"><h4>已知毒素</h4><p>${esc(data.toxin)}</p></div>`
      : '';

    const engineTag = data.engine === 'demo'
      ? '<span>演示模式 · 结论不可信</span>'
      : `<span>${esc(data.model || '视觉模型')}</span>`;

    return `
      <div class="res-head">
        <div class="ring-wrap">
          <svg class="ring" viewBox="0 0 78 78" aria-hidden="true">
            <circle class="track" cx="39" cy="39" r="34"></circle>
            <circle class="fill" id="confRing" cx="39" cy="39" r="34" stroke="${esc(color)}"></circle>
          </svg>
          <span class="ring-num"><span>${conf}<small>%</small></span><em>置信度</em></span>
        </div>
        <div class="res-title">
          <h3>${esc(data.name_cn || '未识别')}</h3>
          ${data.name_latin ? `<span class="res-latin">${esc(data.name_latin)}</span>` : ''}
          <div class="risk ${esc(safety.cls)}">
            <span class="badge">${esc(safety.label)}</span>
            <span>${esc(data.edibility || '暂无可靠的可食性判断。')}</span>
          </div>
        </div>
      </div>

      ${photoUrl ? `<img class="res-photo" src="${esc(photoUrl)}" alt="识别的原图">` : ''}
      ${habitat}
      ${features}
      ${toxin}
      ${lookalikes}

      ${data.lookalike_danger ? `<div class="alert-box">
        <span><b>注意：</b>所列相似种中包含剧毒种类，仅凭外观无法可靠区分。绝对不要采食。</span>
      </div>` : ''}

      ${data.safety_degraded ? `<div class="alert-box">
        <span><b>保守判定：</b>模型把握不足，已自动下调风险等级。请补拍更清晰的菌褶与菌柄基部照片。</span>
      </div>` : ''}

      ${data.advice ? `<div class="block"><h4>下一步建议</h4><p>${esc(data.advice)}</p></div>` : ''}

      <div class="alert-box" style="border-left-color:var(--clay);background:var(--clay-soft);color:var(--clay)">
        <span><b>安全底线：</b>本结果由 AI 生成，可能错误。不认识的野生菌一律不采、不买、不吃；如需确认请联系当地疾控或真菌专业人员。</span>
      </div>

      <div class="meta-row">
        ${engineTag}
        <span>耗时 ${Math.max(1, Math.round((data.elapsed_ms || 0) / 100) / 10)} s</span>
        <span>${esc(new Date().toLocaleString('zh-CN', { hour12: false }))}</span>
      </div>

      <div class="sheet-actions">
        <button class="btn-primary" data-act="retake" type="button">再拍一张</button>
        <button class="btn-ghost" data-act="close" type="button">关闭</button>
      </div>`;
  }

  function animateRing(confidence) {
    const ring = document.getElementById('confRing');
    if (!ring) return;
    const circumference = 2 * Math.PI * 34;
    ring.style.strokeDasharray = String(circumference);
    ring.style.strokeDashoffset = String(circumference);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        ring.style.strokeDashoffset = String(circumference * (1 - Math.max(0, Math.min(1, confidence || 0))));
      });
    });
  }

  function showError(message) {
    $('sheetBody').innerHTML = `
      <div class="state-block">
        <h3>这次没识别成功</h3>
        <p>${esc(message)}</p>
        <div class="sheet-actions">
          <button class="btn-primary" data-act="retake" type="button">重新拍摄</button>
          <button class="btn-ghost" data-act="close" type="button">关闭</button>
        </div>
      </div>`;
    openSheet();
  }

  /* ---------------- 弹层 ---------------- */
  function openSheet() {
    $('sheetBackdrop').hidden = false;
    const sheet = $('resultSheet');
    sheet.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    requestAnimationFrame(() => sheet.classList.add('open'));
  }

  function closeSheet() {
    const sheet = $('resultSheet');
    sheet.classList.remove('open');
    sheet.setAttribute('aria-hidden', 'true');
    $('sheetBackdrop').hidden = true;
    document.body.style.overflow = '';
  }

  /* ---------------- 历史记录 ---------------- */
  function readHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function writeHistory(list) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
    } catch (_) {
      // 配额不足时丢弃最旧的缩略图重试一次
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 3)));
      } catch (__) { /* 放弃写入 */ }
    }
  }

  function saveHistory(result, thumb) {
    if (!thumb) return;
    const list = readHistory();
    list.unshift({
      id: Date.now(),
      ts: Date.now(),
      thumb,
      result: {
        name_cn: result.name_cn,
        name_latin: result.name_latin,
        safety: result.safety,
        confidence: result.confidence,
        engine: result.engine,
        model: result.model,
        edibility: result.edibility,
        toxin: result.toxin,
        features: result.features,
        habitat: result.habitat,
        lookalikes: result.lookalikes,
        lookalike_danger: result.lookalike_danger,
        safety_degraded: result.safety_degraded,
        advice: result.advice,
        is_fungus: result.is_fungus,
        elapsed_ms: result.elapsed_ms,
      },
    });
    writeHistory(list.slice(0, HISTORY_LIMIT));
    renderHistory();
  }

  function renderHistory() {
    const list = readHistory();
    const grid = $('historyGrid');
    $('historyEmpty').hidden = list.length > 0;

    grid.innerHTML = list.map((item) => {
      const safe = SAFETY[item.result.safety] || SAFETY.unknown;
      const color = cssVar(safe.color) || '#7c8b83';
      const bg = cssVar(safe.color === '--ink-3' ? '--surface-2' : safe.color + '-soft') ||
                 'rgba(0,0,0,0.05)';
      const time = new Date(item.ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
      return `<button class="hist-card" data-id="${item.id}" type="button">
        <span class="hist-tag" style="color:${esc(color)};background:${esc(bg)}">${esc(safe.label.split(' ')[0])}</span>
        <img src="${esc(item.thumb)}" alt="${esc(item.result.name_cn)}" loading="lazy">
        <span class="hist-meta">
          <span class="hist-name">${esc(item.result.name_cn || '未识别')}</span>
          <span class="hist-sub">${Math.round((item.result.confidence || 0) * 100)}% · ${esc(time)}</span>
        </span>
      </button>`;
    }).join('');
  }

  /* ---------------- 实时取景 ---------------- */
  const cameraSupported = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

  async function openCamera() {
    if (!cameraSupported) {
      showError('当前浏览器不支持调用摄像头，请用「拍照识别」或「相册」入口。');
      return;
    }
    if (!window.isSecureContext) {
      showError('实时取景需要 HTTPS 环境。请用「拍照识别」按钮，或在电脑上用 --https 参数启动服务。');
      return;
    }
    try {
      state.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: state.facing }, width: { ideal: 1920 }, height: { ideal: 1440 } },
        audio: false,
      });
      const video = $('cameraVideo');
      video.srcObject = state.stream;
      await video.play();
      $('cameraLayer').hidden = false;
    } catch (err) {
      const reason = err && err.name === 'NotAllowedError'
        ? '摄像头权限被拒绝。请在浏览器设置中允许访问，或改用「拍照识别」。'
        : '无法打开摄像头，请改用「拍照识别」。';
      showError(reason);
    }
  }

  function closeCamera() {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }
    $('cameraVideo').srcObject = null;
    $('cameraLayer').hidden = true;
  }

  async function captureFrame() {
    const video = $('cameraVideo');
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    closeCamera();
    if (blob) runIdentify(new File([blob], 'capture.jpg', { type: 'image/jpeg' }));
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    // 拍照 / 相册
    $('shutterBtn').addEventListener('click', () => $('cameraInput').click());
    $('albumBtn').addEventListener('click', () => $('albumInput').click());

    const onPick = (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = '';
      if (file) runIdentify(file);
    };
    $('cameraInput').addEventListener('change', onPick);
    $('albumInput').addEventListener('change', onPick);

    // 实时取景
    $('liveBtn').addEventListener('click', openCamera);
    $('closeCamera').addEventListener('click', closeCamera);
    $('captureBtn').addEventListener('click', captureFrame);
    $('flipBtn').addEventListener('click', async () => {
      state.facing = state.facing === 'environment' ? 'user' : 'environment';
      closeCamera();
      await openCamera();
    });

    // 扫描取消
    $('scanCancel').addEventListener('click', () => {
      if (state.controller) state.controller.abort();
      closeScan();
    });

    // 结果面板
    $('sheetBackdrop').addEventListener('click', closeSheet);
    $('sheetBody').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'close') closeSheet();
      if (btn.dataset.act === 'retake') {
        closeSheet();
        $('cameraInput').click();
      }
    });

    // 下滑关闭
    bindSheetDrag();

    // 历史
    $('historyGrid').addEventListener('click', (event) => {
      const card = event.target.closest('.hist-card');
      if (!card) return;
      const item = readHistory().find((x) => String(x.id) === card.dataset.id);
      if (item) renderResult(item.result, item.thumb);
    });
    $('clearHistory').addEventListener('click', () => {
      if (!readHistory().length) return;
      if (window.confirm('清空所有本机识别记录？')) {
        writeHistory([]);
        renderHistory();
      }
    });

    // 指南
    $('guideBtn').addEventListener('click', () => { $('guideModal').hidden = false; });
    $('guideModal').addEventListener('click', (event) => {
      if (event.target.id === 'guideModal' || event.target.closest('[data-close-modal]')) {
        $('guideModal').hidden = true;
      }
    });

    // Esc 关闭
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!$('guideModal').hidden) $('guideModal').hidden = true;
      else if (state.stream) closeCamera();
      else if ($('resultSheet').classList.contains('open')) closeSheet();
    });

    // 顶栏描边
    window.addEventListener('scroll', () => {
      document.body.classList.toggle('scrolled', window.scrollY > 6);
    }, { passive: true });

    // 切后台时释放摄像头
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.stream) closeCamera();
    });

    // 实时取景不可用时给出提示（不直接禁用，让用户点了能看到原因）
    if (!cameraSupported || !window.isSecureContext) {
      $('liveBtn').title = window.isSecureContext
        ? '当前浏览器不支持调用摄像头'
        : '实时取景需要 HTTPS，请用「拍照识别」';
    }
  }

  function bindSheetDrag() {
    const sheet = $('resultSheet');
    const grip = $('sheetGrip');
    let startY = 0;
    let delta = 0;
    let dragging = false;

    const onStart = (event) => {
      if (!sheet.classList.contains('open')) return;
      dragging = true;
      startY = event.touches ? event.touches[0].clientY : event.clientY;
      delta = 0;
      sheet.style.transition = 'none';
    };
    const onMove = (event) => {
      if (!dragging) return;
      const y = event.touches ? event.touches[0].clientY : event.clientY;
      delta = Math.max(0, y - startY);
      sheet.style.transform = `translate(-50%, ${delta}px)`;
    };
    const onEnd = () => {
      if (!dragging) return;
      dragging = false;
      sheet.style.transition = '';
      sheet.style.transform = '';
      if (delta > 96) closeSheet();
    };

    grip.addEventListener('touchstart', onStart, { passive: true });
    grip.addEventListener('touchmove', onMove, { passive: true });
    grip.addEventListener('touchend', onEnd);
    grip.addEventListener('mousedown', onStart);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  }

  /* ---------------- 启动 ---------------- */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* HTTP 环境下静默跳过 */ });
    });
  }

  function boot() {
    initTheme();
    bindEvents();
    renderHistory();
    checkEngine();
    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
