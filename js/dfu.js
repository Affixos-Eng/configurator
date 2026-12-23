/* Firmware update tab: wires the DFU view to the SMP / MCUboot / BLE modules.
 * Merged from Affixos-Eng/webdfu (js/app.js @ 69f9af8); element ids are
 * prefixed dfu- where they would clash with the Configure tab. */
(function () {
  'use strict';
  const A = window.Affixos;
  const { smp, mcuboot, upload } = A;
  const $ = (id) => document.getElementById(id);

  let transport = null;
  let client = null;
  let file = null;            // { name, bytes, check }
  let images = [];
  let busy = false;
  let sessionEnded = false;   // set once we sent reset: disconnect is expected
  let abortCtl = null;

  // ── UI helpers ──────────────────────────────────────────────────────────
  function setStatus(text, kind) {
    $('dfu-status-text').textContent = text;
    $('dfu-status').className = 'status' + (kind ? ' ' + kind : '');
  }
  function log(msg, isErr) {
    const el = $('log');
    const line = document.createElement('div');
    if (isErr) line.className = 'e';
    line.textContent = new Date().toLocaleTimeString() + '  ' + msg;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }
  function fail(prefix, err) {
    const msg = (err && err.message) || String(err);
    setStatus(prefix + ': ' + msg, 'error');
    log(prefix + ': ' + msg, true);
  }
  function showDevicePanel(show) {
    $('dfu-device').classList.toggle('hidden', !show);
    $('dfu-connect-view').classList.toggle('hidden', show);
  }
  // The running slot already holding this exact image (same MCUboot hash), or null.
  // MCUboot's hash covers header + payload, not the signature, so re-signing the
  // same build does not make it a different image.
  function runningCopyOfFile() {
    if (!file || !file.check.ok || !file.check.hash) return null;
    const hit = smp.findImageByHash(images, file.check.hash);
    return hit && (hit.active || hit.slot === 0) ? hit : null;
  }
  function sameImageMsg(img) {
    return 'This image is already running on the device (slot ' + img.slot + ', v' + img.version + ', same image hash). ' +
      'MCUboot can\'t install an image over itself: the device would accept the upload, then reject the install with ' +
      '"unknown error (rc=1)". Bump the version in app/uwb_ips/common/version.h, rebuild, and upload the new zephyr.signed.bin.';
  }
  function fmtKB(n) { return (n / 1024).toFixed(1) + ' KB'; }
  function fmtEta(s) { return s == null || !isFinite(s) ? '' : s >= 60 ? Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's left' : Math.round(s) + 's left'; }

  function refreshButtons() {
    const connected = !!client && transport && transport.connected;
    const canUpload = connected && !busy && file && file.check.ok && !runningCopyOfFile();
    $('upload').disabled = !canUpload;
    $('m-upload').disabled = !canUpload;
    $('refresh').disabled = !connected || busy;
    for (const id of ['m-test', 'm-confirm']) $(id).disabled = !connected || busy;
    for (const id of ['m-reset', 'm-erase', 'm-echo']) $(id).disabled = !connected || busy;
    $('cancel').classList.toggle('hidden', !(busy && abortCtl));
  }

  function renderSlots() {
    const wrap = $('slots');
    wrap.textContent = '';
    if (!images.length) {
      const d = document.createElement('div'); d.className = 'slot';
      d.innerHTML = '<span class="slot-info">No images reported.</span>';
      wrap.appendChild(d); return;
    }
    for (const img of images) {
      const d = document.createElement('div'); d.className = 'slot';
      const badge = document.createElement('span');
      badge.className = 'slot-badge' + (img.active ? ' active' : '');
      badge.textContent = 'slot ' + img.slot;
      const info = document.createElement('span'); info.className = 'slot-info';
      const ver = document.createElement('span'); ver.className = 'ver'; ver.textContent = 'v' + img.version;
      info.appendChild(ver);
      const flags = [img.active && 'active', img.confirmed && 'confirmed', img.pending && 'pending', img.permanent && 'permanent', !img.bootable && 'not bootable'].filter(Boolean).join(' · ');
      if (flags) { const f = document.createElement('span'); f.className = 'slot-flags'; f.textContent = ' · ' + flags; info.appendChild(f); }
      if (img.hashHex) { const h = document.createElement('span'); h.className = 'hash'; h.textContent = ' ' + img.hashHex.slice(0, 12) + '…'; info.appendChild(h); }
      d.appendChild(badge); d.appendChild(info);
      wrap.appendChild(d);
    }
    if (!images.some((i) => i.slot === 1)) {
      const d = document.createElement('div'); d.className = 'slot slot-empty';
      d.innerHTML = '<span class="slot-badge">slot 1</span><span class="slot-info">empty (upload area)</span>';
      wrap.appendChild(d);
    }
  }

  async function refreshSlots(opts) {
    images = await smp.commands.imageList(client, opts);
    renderSlots();
    if (file) renderFile();   // re-check the picked file against what the device runs
    refreshButtons();
    log('Image list: ' + images.map((i) => 'slot' + i.slot + ' v' + i.version + (i.hashHex ? ' ' + i.hashHex.slice(0, 8) : '')).join(', '));
    return images;
  }

  const MTU_HINT = ' If this keeps happening the link MTU is probably too small for the device\'s reply (the firmware drops replies larger than ATT MTU − 3). ' +
    'Try another computer/browser (Windows/Linux/Android Chrome negotiate a larger MTU than macOS).';

  // ── connect / disconnect ────────────────────────────────────────────────
  async function connect() {
    try {
      sessionEnded = false;
      $('dfu-done').classList.add('hidden');
      setStatus('Requesting device…', 'busy');
      transport = new A.BleSmpTransport({
        writeSize: clampInt($('mtu').value, 20, 509, 140),
        onDisconnect: onDisconnected,
      });
      client = await transport.connect();
      $('dfu-device-name').textContent = transport.name;
      showDevicePanel(true);
      setStatus('Connected. Reading image slots…', 'busy');
      log('Connected to ' + transport.name);
      refreshButtons();
      try {
        await refreshSlots();
        const dup = runningCopyOfFile();
        if (dup) setStatus(sameImageMsg(dup), 'error');
        else setStatus(file ? 'Connected. Ready to upload.' : 'Connected. Pick a signed firmware image.', 'ok');
      } catch (e) {
        images = []; renderSlots();
        fail('Connected, but the image list failed', e);
        if (e.timeout) setStatus('Connected, but the device did not answer the image-list request.' + MTU_HINT, 'error');
      }
    } catch (err) {
      if (err && err.name === 'NotFoundError') setStatus('No device selected.');
      else fail('Connect failed', err);
      showDevicePanel(false);
    }
    refreshButtons();
  }

  function disconnect() {
    if (!transport || !transport.connected) return;
    if (!confirm('Disconnecting now makes the device reboot out of DFU mode (any unfinished upload is abandoned). Disconnect?')) return;
    transport.disconnect();
  }

  function onDisconnected() {
    const wasBusy = busy;
    client = null;
    refreshButtons();
    showDevicePanel(false);
    if (sessionEnded) return;
    if (wasBusy) setStatus('Bluetooth link dropped during the operation. The device reboots out of DFU mode when this happens — re-enter DFU mode and try again.', 'error');
    else setStatus('Disconnected. The device reboots into normal mode (re-enter DFU mode to reconnect).');
    log('Disconnected');
  }

  // ── file selection ──────────────────────────────────────────────────────
  function acceptFile(f) {
    const reader = new FileReader();
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result);
      const check = mcuboot.validateImage(bytes);
      file = { name: f.name, bytes, check };
      renderFile();
      const dup = runningCopyOfFile();
      if (!check.ok) setStatus(f.name + ': ' + check.errors[0], 'error');
      else if (dup) setStatus(sameImageMsg(dup), 'error');
      else setStatus('Image v' + check.header.versionString + ' ready to ' + (client ? 'upload.' : 'upload once connected.'), 'ok');
      refreshButtons();
    };
    reader.onerror = () => fail('Could not read file', reader.error);
    reader.readAsArrayBuffer(f);
  }

  function renderFile() {
    const dz = $('drop-zone');
    const c = file.check;
    const dup = runningCopyOfFile();
    dz.classList.toggle('has-file', c.ok && !dup);
    const label = $('drop-label'); label.textContent = '';
    const nm = document.createElement('span'); nm.className = 'file-name'; nm.textContent = file.name;
    const meta = document.createElement('div'); meta.className = 'file-meta';
    meta.textContent = (c.header ? 'v' + c.header.versionString + ' · ' : '') + fmtKB(file.bytes.length);
    label.appendChild(nm); label.appendChild(meta);

    const box = $('file-checks'); box.textContent = '';
    const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; box.appendChild(d); };
    c.errors.forEach((e) => add('err', '✕ ' + e));
    if (dup) add('err', '✕ ' + sameImageMsg(dup));
    c.warnings.forEach((w) => add('warn', '⚠ ' + w));
    if (c.ok) {
      add('okline', '✓ MCUboot header OK (magic 0x96f3b83d, ' + c.signatures.join('/') + ' signature)');
      if (c.hash) add('okline', '✓ Image hash ' + smp.bytesToHex(c.hash).slice(0, 16) + '…');
    }
  }

  // ── operations ──────────────────────────────────────────────────────────
  async function run(label, fn) {
    if (busy) return;
    busy = true; refreshButtons();
    try { return await fn(); }
    catch (e) {
      if (e && e.name === 'AbortError') { setStatus('Upload cancelled. Slot 1 holds a partial image; nothing was installed.', ''); log('Cancelled'); }
      else {
        let msg = e;
        if (e && e.timeout) msg = new Error(e.message + '. The write size may be too large for this link, or the device left DFU mode (60 s window). Re-enter DFU mode and retry, lowering "GATT write size" if it repeats.');
        fail(label + ' failed', msg);
      }
      return undefined;
    } finally { busy = false; abortCtl = null; refreshButtons(); }
  }

  function setProgress(p) {
    const pct = Math.floor((p.off / p.total) * 100);
    $('progress-fill').style.width = pct + '%';
    $('progress-pct').textContent = pct + '%';
    $('progress-rate').textContent = Math.round(p.off / 1024) + ' / ' + Math.round(p.total / 1024) + ' KB · ' +
      (p.bytesPerSec / 1024).toFixed(1) + ' KB/s ' + fmtEta(p.etaSec);
    setStatus('Uploading ' + file.name + '… ' + pct + '%', 'busy');
  }

  function applyLinkSettings() {
    client.writeSize = clampInt($('mtu').value, 20, 509, 140);
    return clampInt($('frame').value, 256, 2400, 2048);
  }

  async function doUpload() {
    const maxFrame = applyLinkSettings();
    let sha = null;
    if (window.crypto && crypto.subtle) sha = new Uint8Array(await crypto.subtle.digest('SHA-256', file.bytes));
    $('progress').classList.add('visible');
    abortCtl = new AbortController(); refreshButtons();
    log('Uploading ' + file.name + ' (' + file.bytes.length + ' B, frame ' + maxFrame + ', write ' + client.writeSize + ')');
    const r = await upload.uploadImage(client, file.bytes, { maxFrame, sha, signal: abortCtl.signal, onProgress: setProgress });
    abortCtl = null;
    log('Upload complete in ' + r.seconds.toFixed(1) + ' s (' + r.requests + ' requests)');
    return r;
  }

  /** Slot-1 hash: from the device if it will tell us, else from the file's own TLV. */
  async function findUploadedHash() {
    const want = file.check.hash;
    try {
      const list = await refreshSlots();
      const s1 = list.find((i) => i.slot === 1);
      if (!s1 || !s1.hash) throw new Error('Uploaded image is not visible in slot 1 (device rejected it?)');
      if (want && s1.hashHex !== smp.bytesToHex(want)) throw new Error('Slot 1 hash does not match the file — the upload is corrupt, retry it.');
      assertNotRunning(list, s1);
      return s1.hash;
    } catch (e) {
      if (e.timeout && want) { log('Image list timed out; using the hash from the image file.', true); return want; }
      throw e;
    }
  }

  // Backstop for the install step: marking slot 1 when it holds the running image
  // fails on the device with a bare "unknown error (rc=1)", so say why instead.
  function assertNotRunning(list, s1) {
    const running = list.find((i) => i.slot !== 1 && (i.active || i.slot === 0));
    if (running && s1 && s1.hashHex && running.hashHex === s1.hashHex) throw new Error(sameImageMsg(running));
  }

  async function markTest(hash) {
    try {
      images = await smp.commands.imageSetPending(client, hash, false, { timeoutMs: 15000 });
      renderSlots();
      log('Slot 1 marked for test (install on next boot)');
      return true;
    } catch (e) {
      if (e.timeout) { log('No reply to "test" (the reply may be larger than the link MTU); continuing.', true); return false; }
      throw e;
    }
  }

  async function sendReset() {
    sessionEnded = true;
    try { await smp.commands.reset(client, { timeoutMs: 5000 }); } catch (e) { /* link usually drops first */ }
    log('Reset sent');
  }

  function showDone() {
    const d = $('dfu-done');
    d.classList.remove('hidden');
    d.innerHTML = '';
    const b = document.createElement('b'); b.textContent = 'Update sent. ';
    d.appendChild(b);
    d.appendChild(document.createTextNode(
      'MCUboot is installing the new firmware (about 10 s, LEDs off), then the device boots into its normal 15 s config window. ' +
      'To verify, connect on the Configure tab and check the firmware version, or re-enter DFU mode and reconnect here: slot 0 should show v' +
      (file && file.check.header ? file.check.header.versionString : '?') + '.'));
  }

  async function installFlow() {
    await run('Update', async () => {
      await doUpload();
      setStatus('Upload complete. Marking image for install…', 'busy');
      const hash = await findUploadedHash();
      const acked = await markTest(hash);
      setStatus('Resetting device — it will install the image on reboot…', 'busy');
      await sendReset();
      setStatus(acked ? 'Update sent. Device is installing the new firmware.' : 'Update sent, but the device did not acknowledge the install mark. Check the version after reboot.', acked ? 'ok' : 'busy');
      showDone();
      // Device drops the link on reset; the panel hides via onDisconnected.
    });
  }

  function bindManual() {
    $('m-upload').addEventListener('click', () => run('Upload', async () => {
      await doUpload();
      await refreshSlots().catch((e) => log('Image list after upload failed: ' + e.message, true));
      setStatus('Upload complete. Use “Mark for test”, then “Reset device” to install.', 'ok');
    }));
    $('m-test').addEventListener('click', () => run('Mark for test', async () => {
      const s1 = images.find((i) => i.slot === 1);
      const hash = s1 && s1.hash ? s1.hash : (file && file.check.hash);
      if (!hash) throw new Error('No image in slot 1 to mark. Upload one first.');
      assertNotRunning(images, s1 && s1.hash ? s1 : { hashHex: smp.bytesToHex(hash) });
      const ok = await markTest(hash);
      setStatus(ok ? 'Slot 1 marked for test. Reset the device to install it.' : 'Mark sent but not acknowledged.', ok ? 'ok' : 'busy');
    }));
    $('m-confirm').addEventListener('click', () => run('Confirm', async () => {
      const s1 = images.find((i) => i.slot === 1);
      if (s1 && s1.hash && (s1.pending || !s1.confirmed)) images = await smp.commands.imageSetPending(client, s1.hash, true);
      else images = await smp.commands.imageConfirm(client);
      renderSlots();
      setStatus('Confirmed.', 'ok'); log('Confirm sent');
    }));
    $('m-reset').addEventListener('click', () => {
      if (!confirm('Reset the device now? If slot 1 is marked, it will be installed.')) return;
      run('Reset', async () => { setStatus('Resetting…', 'busy'); await sendReset(); setStatus('Reset sent. The device is rebooting.', 'ok'); });
    });
    $('m-erase').addEventListener('click', () => {
      if (!confirm('Erase the image in slot 1 (the upload area)? The running firmware in slot 0 is not touched.')) return;
      run('Erase', async () => {
        setStatus('Erasing slot 1…', 'busy');
        await smp.commands.imageErase(client, { timeoutMs: 30000 });
        await refreshSlots().catch(() => { images = images.filter((i) => i.slot !== 1); renderSlots(); });
        setStatus('Slot 1 erased.', 'ok');
      });
    });
    $('m-echo').addEventListener('click', () => run('Link test', async () => {
      applyLinkSettings();
      // One small write; echoed back in one notification.
      const text = 'x'.repeat(Math.max(10, Math.min(client.writeSize - 20, 200)));
      await smp.commands.echo(client, text, { timeoutMs: 8000 });
      setStatus('Link test OK (echoed ' + text.length + ' bytes).', 'ok'); log('Echo OK');
    }));
  }

  function clampInt(v, lo, hi, dflt) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
  }

  // ── wire up ─────────────────────────────────────────────────────────────
  $('dfu-connect').addEventListener('click', connect);
  $('dfu-disconnect').addEventListener('click', disconnect);
  $('upload').addEventListener('click', installFlow);
  $('refresh').addEventListener('click', () => run('Refresh', () => refreshSlots().catch((e) => { throw e; })));
  $('cancel').addEventListener('click', () => { if (abortCtl) abortCtl.abort(); });
  bindManual();

  const dz = $('drop-zone');
  dz.addEventListener('click', () => $('file-input').click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file-input').click(); } });
  $('file-input').addEventListener('change', (e) => { if (e.target.files.length) acceptFile(e.target.files[0]); });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault(); dz.classList.remove('dragover');
    if (e.dataTransfer.files.length) acceptFile(e.dataTransfer.files[0]);
  });
  window.addEventListener('beforeunload', (e) => { if (busy) { e.preventDefault(); e.returnValue = ''; } });

  if (!A.BleSmpTransport.isSupported()) {
    $('dfu-unsupported').classList.remove('hidden');
    $('dfu-connect').disabled = true;
    setStatus('Web Bluetooth unavailable.', 'error');
  } else if (!window.isSecureContext) {
    $('dfu-unsupported').classList.remove('hidden');
    $('dfu-connect').disabled = true;
    setStatus('Needs HTTPS or localhost.', 'error');
  }
  refreshButtons();

  // Used by the Configure tab after it sends "Enter DFU mode".
  A.dfuUi = { setStatus, isBusy: () => busy, isConnected: () => !!client };
})();
