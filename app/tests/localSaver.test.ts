import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { initialLocalSaver, parseSaverForm, saverFormState } from '../src/localSaver';
import { loadConfig, saveConfig, type LocalConfig } from '../src/config';
const dirs: string[] = [];
const file = () => { const dir = mkdtempSync(join(tmpdir(), 'saver-local-')); dirs.push(dir); return join(dir, 'config.json'); };
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));
const id = 'a'.repeat(32);
const id2 = 'b'.repeat(32);
const current: LocalConfig = { kioskUrl: 'https://kiosk.test', pinHash: 'saved-pin-hash', jellyfin: { internalUrl: 'http://jf.test:8096', externalUrl: 'https://outside.test', user: 'kiosk', password: 'saved-secret' } };
const input = { internalUrl: 'http://jf.test:8096', externalUrl: 'https://outside.test', user: 'kiosk', password: '', links: `https://outside.test/web/#/homevideos?topParentId=${id}`, enabled: true, idleMinutes: 1, muted: true };
const settings = { enabled: true, idleMinutes: 2, muted: true, sources: [{ itemId: id2 }] };
it('переносит старый кэш один раз, локальные изменения приоритетнее кэша', () => {
  const path = file(); writeFileSync(path, JSON.stringify(settings));
  expect(initialLocalSaver(current, path)).toEqual({ settings, origin: 'cache' });
  const cfg = { ...current, screensaver: { ...settings, sources: [{ itemId: id }] } };
  expect(initialLocalSaver(cfg, path)).toEqual({ settings: cfg.screensaver, origin: 'local' });
});
it('без кэша и с битым кэшем открывает выключенную локальную настройку без сетевого запроса', () => {
  const path = file();
  expect(initialLocalSaver(current, path).settings).toEqual({ enabled: false, idleMinutes: 1, muted: true, sources: [] });
  writeFileSync(path, 'broken'); expect(initialLocalSaver(current, path).origin).toBe('empty');
});
it.each([
  `https://outside.test/web/#/details?id=${id}`,
  `https://outside.test/web/#/homevideos?topParentId=${id}`,
  `http://jf.test:8096/web/#/folder?parentId=${id}`,
  `https://outside.test/Items/${id}/Download?ApiKey=should-not-persist`, id.toUpperCase(),
])('принимает ссылку %s и сохраняет только ID без ключей', (links) => {
  const res = parseSaverForm({ ...input, links }, current);
  expect(res.ok).toBe(true); if (!res.ok) return;
  expect(res.config.screensaver?.sources).toEqual([{ itemId: id }]);
  expect(JSON.stringify(res)).not.toContain('should-not-persist');
  expect(res.config.jellyfin?.password).toBe('saved-secret'); expect(res.config.pinHash).toBe('saved-pin-hash');
});
it('не подменяет сервер по чужой ссылке и не раскрывает её ключ в ошибке', () => {
  const res = parseSaverForm({ ...input, links: `https://foreign.test/web/#/details?id=${id}&ApiKey=secret-value` }, current);
  expect(res.ok).toBe(false); if (res.ok) return;
  expect(res.error).toContain('другому серверу'); expect(res.error).not.toContain('secret-value');
});
it('не сохраняет часть списка при ошибке в одной строке и убирает дубли', () => {
  const bad = parseSaverForm({ ...input, links: `${id}\nмусор` }, current);
  expect(bad.ok).toBe(false); if (!bad.ok) expect(bad.error).toContain('Строка 2');
  const good = parseSaverForm({ ...input, links: `${id}\n${id2}\n${id}` }, current);
  if (!good.ok) throw Error(good.error);
  expect(good.config.screensaver?.sources.map(s => s.itemId)).toEqual([id, id2]);
});
it('проверяет протокол, базовый адрес и время простоя', () => {
  for (const override of [{ internalUrl: 'file:///secret' }, { internalUrl: 'https://jf.test?ApiKey=secret' }, { internalUrl: 'https://user:secret@jf.test' }, { internalUrl: 'https://jf.test/web/' }, { idleMinutes: 0 }, { idleMinutes: 61 }]) {
    expect(parseSaverForm({ ...input, ...override }, current).ok).toBe(false);
  }
});
it('пустой список допустим только при отключённом автоматическом запуске', () => {
  expect(parseSaverForm({ ...input, links: '' }, current).ok).toBe(false);
  expect(parseSaverForm({ ...input, links: '', enabled: false }, current).ok).toBe(true);
});
it('сохраняет новые настройки на диск, переживает перезапуск и отдаёт форму без пароля', () => {
  const result = parseSaverForm(input, current); if (!result.ok) throw Error(result.error);
  const path = file(); saveConfig(path, result.config);
  const loaded = loadConfig(path); expect(loaded).toEqual(result.config);
  const state = saverFormState(loaded);
  expect(state.links).toBe(`https://outside.test/web/#/details?id=${id}`);
  expect(state.hasPassword).toBe(true); expect(JSON.stringify(state)).not.toMatch(/saved-secret|saved-pin-hash/);
  expect(readFileSync(path, 'utf8')).not.toContain('topParentId');
});
it('битые настройки заставки не сбрасывают PIN или доступ Jellyfin', () => {
  const path = file(); writeFileSync(path, JSON.stringify({ ...current, screensaver: 'broken' }));
  const cfg = loadConfig(path);
  expect(cfg.pinHash).toBe(current.pinHash); expect(cfg.jellyfin).toEqual(current.jellyfin); expect(cfg.screensaver).toBeUndefined();
});
