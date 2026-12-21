(function () {
  'use strict';

  const form = document.getElementById('login-form');
  const input = document.getElementById('token-input');
  const errorEl = document.getElementById('login-error');
  const submitBtn = document.getElementById('login-submit');

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.classList.remove('hidden');
  }

  function clearError() {
    if (!errorEl) return;
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }

  if (!form || !input || !submitBtn) return;

  input.addEventListener('input', clearError);

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    clearError();

    const token = input.value.trim();
    if (!token) {
      showError('请输入访问口令。');
      input.focus();
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = '验证中…';

    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({ token: token }),
      });

      if (response.ok) {
        window.location.replace('/');
        return;
      }

      if (response.status === 401) {
        showError('访问口令不正确，请重新输入。');
      } else if (response.status === 429) {
        showError('尝试次数过多，请稍后再试。');
      } else if (response.status === 403) {
        showError('当前访问来源不被允许，请确认使用正确的地址访问。');
      } else {
        showError('登录失败（HTTP ' + response.status + '），请稍后重试。');
      }
      input.select();
      input.focus();
    } catch {
      showError('网络请求失败，请检查与工作台的连通性后重试。');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '进入工作台';
    }
  });
})();
