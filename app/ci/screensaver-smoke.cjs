// Интеграционный тест установленного EXE на одноразовой Windows CI.
// Подменены только серверные ответы. Окна, preload, IPC и проигрыватель — настоящие.
const { _electron: electron } = require('playwright-core');
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw Error('Windows CI only');
async function dismissVideo(page) {
  const closed = page.waitForEvent('close');
  try { await page.mouse.click(200, 200); }
  catch (err) {
    // pointerdown закрывает окно раньше mouseup; это ожидаемый результат касания.
    if (!String(err.message).includes('Target page, context or browser has been closed')) throw err;
  }
  await closed;
}

const media = readFileSync(join(__dirname, '../tests/fixtures/saver.webm'));
let badVideo = false;
const server = createServer((req, res) => {
  if (badVideo) { res.writeHead(404); return res.end(); }
  // Chromium умеет воспроизводить короткую полную WebM-фикстуру без Range.
  res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': media.length }); res.end(media);
});
(async () => {
  await new Promise(resolve => server.listen(18996, '127.0.0.1', resolve));
  const app = await electron.launch({ executablePath: 'C:\\Program Files\\MaximaKiosk\\MaximaKiosk.exe', timeout: 60000 });
  let service;
  try {
    const main = await app.firstWindow();
    // Локальная страница приложения: проверка не зависит от доступности сайта клиники.
    await app.evaluate(async ({ BrowserWindow, app, powerMonitor }) => {
      globalThis.__ciIdle = 0;
      powerMonitor.getSystemIdleTime = () => globalThis.__ciIdle;
      globalThis.__ciMode = 'password';
      globalThis.__settingsCalls = 0;
      globalThis.fetch = async (input) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/screensaver.json')) { globalThis.__settingsCalls++; throw Error('Сервер настроек недоступен'); }
        if (u.pathname === '/System/Info/Public') return Response.json({});
        if (u.pathname === '/Users/AuthenticateByName') return globalThis.__ciMode === 'password' ? new Response('', { status: 401 }) : Response.json({ AccessToken: 'ci-token', User: { Id: 'ci' } });
        if (u.pathname === '/Items') return Response.json({ Items: globalThis.__ciMode === 'empty' ? [] : [{ Id: 'a'.repeat(32), Name: 'Проверочное видео', Type: 'Video' }] });
        return new Response('', { status: 404 });
      };
      const mainWindow = globalThis.__ciMainId ? BrowserWindow.fromId(globalThis.__ciMainId) : BrowserWindow.getAllWindows()[0];
      globalThis.__ciMainId = mainWindow.id;
      mainWindow.webContents.stop();
      await mainWindow.loadFile(app.getAppPath() + '/pages/offline.html');
    });
    const next = app.waitForEvent('window');
    for (let i = 0; i < 5; i++) await main.mouse.click(30, 30);
    service = await next;
    await service.getByRole('heading', { name: 'Введите PIN', exact: true }).waitFor();
    await assert.rejects(service.evaluate(() => window.kiosk.testScreensaver()), /нужен PIN/);
    await assert.rejects(service.evaluate(() => window.kiosk.exportLog()), /нужен PIN/);
    await assert.rejects(service.evaluate(() => window.kiosk.saverSettings()), /нужен PIN/);
    await assert.rejects(service.evaluate(() => window.kiosk.saveSaverSettings({})), /нужен PIN/);
    for (const digit of '2468') await service.getByRole('button', { name: digit, exact: true }).click();
    await service.getByRole('button', { name: 'OK', exact: true }).click();
    await service.getByRole('button', { name: 'Проверить заставку', exact: true }).waitFor();
    await service.screenshot({ path: 'shots/4-service-menu.png' });
    // Старый кэш перенёсся, пароль не отдан renderer. Меняем ссылку через настоящую форму.
    const initial = await service.evaluate(() => window.kiosk.saverSettings());
    assert.equal(initial.sources[0].itemId, 'b'.repeat(32)); assert(!('password' in initial));
    await service.getByRole('button', { name: 'Заставка: настройки', exact: true }).click();
    await service.locator('[name=links]').fill('https://foreign.test/web/#/details?id=' + 'a'.repeat(32));
    await service.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await service.getByText('Строка 1: ссылка относится к другому серверу.', { exact: false }).waitFor();
    assert.equal((await service.evaluate(() => window.kiosk.saverSettings())).sources[0].itemId, 'b'.repeat(32));
    await service.locator('[name=links]').fill('http://127.0.0.1:18996/web/#/homevideos?topParentId=' + 'a'.repeat(32) + '&ApiKey=ci-source-secret');
    await service.getByRole('button', { name: 'Сохранить и проверить', exact: true }).click();
    await service.getByRole('heading', { name: 'Результат проверки заставки' }).waitFor();
    assert.match(await service.locator('body').innerText(), /неверный пользователь или пароль/);
    await service.screenshot({ path: 'shots/5-password-diagnostic.png' });

    await app.evaluate(() => { globalThis.__ciMode = 'empty'; });
    await service.getByRole('button', { name: 'Проверить ещё раз' }).click();
    await service.getByRole('heading', { name: 'Результат проверки заставки' }).waitFor();
    assert.match(await service.locator('body').innerText(), /Видео не найдены/);

    await app.evaluate(() => { globalThis.__ciMode = 'ok'; });
    const videoWindow = app.waitForEvent('window');
    await service.getByRole('button', { name: 'Проверить ещё раз' }).click();
    const video = await videoWindow;
    await video.locator('#testHint').waitFor();
    // Реальный декодер должен сдвинуть currentTime. Никаких поддельных playing-событий.
    await video.waitForFunction(() => document.querySelector('#fg').currentTime > 0.3, null, { timeout: 20000 });
    await video.screenshot({ path: 'shots/6-video-preview.png' });
    await dismissVideo(video);
    await service.getByRole('heading', { name: 'Результат проверки заставки' }).waitFor();
    assert.match(await service.locator('body').innerText(), /Воспроизведение началось/);
    assert.match(await service.locator('body').innerText(), /Автозапуск выключен/);
    await service.screenshot({ path: 'shots/7-playback-result.png' });

    badVideo = true;
    await service.getByRole('button', { name: 'Проверить ещё раз' }).click();
    await service.getByRole('heading', { name: 'Результат проверки заставки' }).waitFor({ timeout: 30000 });
    assert.match(await service.locator('body').innerText(), /источник недоступен|проигрыватель отклонил|ошибка сети/);
    const report = await service.locator('body').innerText();
    assert.doesNotMatch(report, /ci-token|ci-fake-password|ApiKey=/);
    await service.screenshot({ path: 'shots/8-media-error.png' });
    await service.getByRole('button', { name: 'Назад в меню' }).click();
    // Включаем автоматический режим локально; сервер настроек всё время недоступен.
    await service.getByRole('button', { name: 'Заставка: настройки', exact: true }).click();
    assert.match(await service.locator('[name=links]').inputValue(), /id=aaaaaaaa/);
    assert.equal(await service.locator('[name=password]').inputValue(), '');
    await service.locator('[name=enabled]').selectOption('true');
    await service.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await service.getByText('Сохранено на этом компьютере.', { exact: false }).waitFor();
    await service.screenshot({ path: 'shots/10-local-settings.png', fullPage: true });
    await service.getByRole('button', { name: 'Назад', exact: true }).click();
    const onDisk = JSON.parse(readFileSync(join(process.env.ProgramData, 'MaximaKiosk', 'config.json'), 'utf8'));
    assert.equal(onDisk.screensaver.sources[0].itemId, 'a'.repeat(32));
    assert.equal(onDisk.screensaver.enabled, true);
    assert.doesNotMatch(JSON.stringify(onDisk), /ci-source-secret/);
    // Автоматический запуск: ждём только опроса (5 с), системный простой подменён.
    badVideo = false;
    const autoWindow = app.waitForEvent('window', { timeout: 20000 });
    await service.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await app.evaluate(() => { globalThis.__ciMode = 'auto'; globalThis.__ciIdle = 61; });
    const autoVideo = await autoWindow;
    await autoVideo.waitForFunction(() => document.querySelector('#fg').currentTime > 0.3, null, { timeout: 20000 });
    await dismissVideo(autoVideo);
    await app.evaluate(async ({ BrowserWindow, app }) => {
      globalThis.__ciIdle = 0;
      const mainWindow = globalThis.__ciMainId ? BrowserWindow.fromId(globalThis.__ciMainId) : BrowserWindow.getAllWindows()[0];
      globalThis.__ciMainId = mainWindow.id;
      mainWindow.webContents.stop();
      await mainWindow.loadFile(app.getAppPath() + '/pages/offline.html');
    });
    const serviceAgain = app.waitForEvent('window');
    for (let i = 0; i < 5; i++) await main.mouse.click(30, 30);
    service = await serviceAgain;
    await service.getByRole('heading', { name: 'Введите PIN', exact: true }).waitFor();
    for (const digit of '2468') await service.getByRole('button', { name: digit, exact: true }).click();
    await service.getByRole('button', { name: 'OK', exact: true }).click();
    // Подменяется только системный выбор пути. Кнопка, IPC и запись файла настоящие.
    const exported = await app.evaluate(({ dialog, app }) => {
      const filePath = app.getPath('temp') + '/MaximaKiosk-ci-report.txt';
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      return filePath;
    });
    await service.getByRole('button', { name: 'Сохранить отчёт', exact: true }).click();
    await service.getByText('Отчёт сохранён:', { exact: false }).waitFor();
    const saved = readFileSync(exported, 'utf8');
    assert.match(saved, /manual-\d+/); assert.match(saved, /auto-\d+/);
    assert.match(saved, /saver.playback.playing/); assert.match(saved, /saver.playback.error/);
    assert.match(saved, /неверный пользователь или пароль/); assert.match(saved, /idle.state/);
    assert.doesNotMatch(saved, /ci-token|ci-fake-password|ci-source-secret|ApiKey=|http:\/\/127|Проверочное видео/);
    const rows = saved.split('\n').filter(x => x.startsWith('{')).map(x => JSON.parse(x));
    assert(rows.some(x => x.attempt?.startsWith('auto-') && x.event === 'saver.playback.playing'));
    await service.screenshot({ path: 'shots/9-export-report.png' });
    await service.getByRole('button', { name: 'Назад в меню' }).click();
    await app.evaluate(({ dialog }) => { dialog.showSaveDialog = async () => ({ canceled: true }); });
    await service.getByRole('button', { name: 'Сохранить отчёт', exact: true }).click();
    await service.getByText('Сохранение отменено.', { exact: true }).waitFor();
    await service.getByRole('button', { name: 'Назад в меню' }).click();
    assert.equal(await app.evaluate(() => globalThis.__settingsCalls), 0, 'Заставка не должна обращаться к веб-админке');
    const closed = app.waitForEvent('close', { timeout: 15000 });
    await service.getByRole('button', { name: 'Выйти на рабочий стол' }).click();
    await closed;
    const second = await electron.launch({ executablePath: 'C:\\Program Files\\MaximaKiosk\\MaximaKiosk.exe', timeout: 60000 });
    try {
      const secondMain = await second.firstWindow();
      await second.evaluate(({ powerMonitor }) => { powerMonitor.getSystemIdleTime = () => 0; });
      // Не конкурировать со штатным openKiosk: годится сайт или его локальная страница ожидания.
      await secondMain.locator('body').waitFor({ state: 'visible', timeout: 30000 });
      const reopened = second.waitForEvent('window');
      for (let i = 0; i < 5; i++) await secondMain.mouse.click(30, 30);
      const secondService = await reopened;
      await secondService.getByRole('heading', { name: 'Введите PIN', exact: true }).waitFor();
      for (const digit of '2468') await secondService.getByRole('button', { name: digit, exact: true }).click();
      await secondService.getByRole('button', { name: 'OK', exact: true }).click();
      const state = await secondService.evaluate(() => window.kiosk.saverSettings());
      assert.equal(state.sources[0].itemId, 'a'.repeat(32)); assert.equal(state.enabled, true);
      const exited = second.waitForEvent('close');
      await secondService.getByRole('button', { name: 'Выйти на рабочий стол' }).click();
      await exited;
    } finally { await second.close().catch(() => {}); }
    console.log('✓ PIN сохранён; ручная диагностика ошибок, реальное видео, автоматический запуск, журнал и экспорт проверены');
  } catch (err) {
    if (service && !service.isClosed()) await service.screenshot({ path: 'shots/diagnostic-failure.png' }).catch(() => {});
    throw err;
  } finally { await app.close().catch(() => {}); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
