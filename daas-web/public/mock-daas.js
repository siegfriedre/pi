const userSelect = document.querySelector('#mock-user');
const spaceSelect = document.querySelector('#mock-space');
const ctxToggle = document.querySelector('#toggle-ctx');

function writeTokenCookie(token) {
  document.cookie = `id_token=${encodeURIComponent(token)}; path=/; SameSite=Lax`;
  document.querySelector('#cur-cookie').textContent = `id_token=${token}`;
}

function writeSpaceCookie(spaceId) {
  // 真实 DaaS 平台仅写 Cookie: spaceId，无需额外调用助手事件；助手同源 iframe 会自动感知同步
  document.cookie = `spaceId=${encodeURIComponent(spaceId)}; path=/; SameSite=Lax`;
  document.querySelector('#cur-space').textContent = `spaceId=${spaceId}`;
}

function updateRouteDisplay() {
  if (!window.location.hash) {
    window.location.hash = '#/ops-logs?apiId=api_user_profile&traceId=tr_20261129_5002';
  }
  document.querySelector('#cur-route').textContent = window.location.hash;
  document.querySelectorAll('.nav-tabs a').forEach(a => {
    a.classList.toggle('active', window.location.hash.startsWith(a.getAttribute('href').split('?')[0]));
  });
}

userSelect.addEventListener('change', () => writeTokenCookie(userSelect.value));
spaceSelect.addEventListener('change', () => writeSpaceCookie(spaceSelect.value));

ctxToggle.addEventListener('change', () => {
  window.DaasAgent?.setContextEnabled(ctxToggle.checked);
});

document.querySelector('#sim-axios-error')?.addEventListener('click', () => {
  // 模拟 Vue2 axios 响应拦截器中上报的报错事件（方案 B，包在 try/catch 里零风险）
  try {
    window.dispatchEvent(new CustomEvent('daas-agent:error', {
      detail: {
        method: 'POST',
        url: '/api/v1/ops/apis/api_user_profile/test?token=should-be-stripped',
        status: 504,
        code: 'DAAS-5002',
        message: 'SQL query execution timed out after 3008ms on dwd_order_detail',
        traceId: 'tr_20261129_5002',
      },
    }));
  } catch (_) {}
});

document.querySelectorAll('.ask-ai').forEach(btn => {
  btn.addEventListener('click', () => {
    const apiId = btn.dataset.api;
    const traceId = btn.dataset.trace;
    const errorCode = btn.dataset.code;
    if (apiId && traceId) {
      window.location.hash = `#/ops-logs?apiId=${encodeURIComponent(apiId)}&traceId=${encodeURIComponent(traceId)}`;
    }
    window.dispatchEvent(new CustomEvent('daas-agent:open', {
      detail: {
        prompt: btn.dataset.prompt,
        apiId,
        traceId,
        errorCode,
        autoSend: true,
      },
    }));
  });
});

window.addEventListener('hashchange', updateRouteDisplay);

writeTokenCookie(userSelect.value);
writeSpaceCookie(spaceSelect.value);
updateRouteDisplay();
